/**
 * next-up-wait-reason
 *
 * Explains why a task that auto-run has picked (「次に着手」) has not started:
 * what it is waiting for, which tasks it waits on, since when, and whether a
 * person should step in. Read-only; it never changes what auto-run does.
 *
 * NOTE: 2026-12-06 22:19〜22:25 the card said only 「次に着手」 while 1819 was
 * held by a restart wait that itself waited on 1806, stuck in preparation with
 * no agent. Nothing on screen told the user it needed action.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { getRestartWaitStartedAt } from '../scheduling/auto-restart-merged-code/restart-wait';
import { resolveAutoRunMaxConcurrency } from '../workflow/auto-run/auto-run-concurrency';

/**
 * A queue item running with no agent for this long is treated as stuck. Long
 * enough for a phase hand-over that runs the verify gates (tsc, tests) without
 * an agent; 1806 sat in preparation for over 6 minutes before it was freed.
 */
export const PREPARING_STUCK_MS = 20 * 60_000;
/** A pick whose own item stays queued this long with a free slot is stuck. */
export const DISPATCH_STUCK_MS = 15 * 60_000;
/** A restart wait drains running work; tasks run 30〜60 minutes, so beyond this it needs a look. */
export const RESTART_WAIT_STUCK_MS = 60 * 60_000;

/** What a picked-but-not-started task is waiting for. */
export type NextUpWaitKind =
  | 'slot_full'
  | 'restart_wait'
  | 'preparing'
  | 'awaiting_approval'
  | 'dispatch_pending'
  | 'unknown';

/** Why a 「次に着手」 task has not started, as shown on its card. */
export interface NextUpWaitReason {
  kind: NextUpWaitKind;
  /** Tasks whose work it waits on (slot holders), oldest first as listed. */
  blockingTaskIds: number[];
  /** When the wait began (ISO), or null when unknown. */
  since: string | null;
  /** True when waiting will not resolve it by itself and a person should look. */
  needsAction: boolean;
}

/** A queue item of the task itself or of a slot holder. */
interface ItemLike {
  status?: string;
  updatedAt: number;
}

/** Inputs of {@link decideNextUpWaitReason}; all already read from the database. */
export interface NextUpWaitInput {
  taskId: number;
  /** The task's own live queue item, if any. */
  ownItem: (ItemLike & { status: string }) | null;
  /** Tasks with an agent execution in flight. */
  executingTaskIds: Set<number>;
  /** Other tasks holding a slot (running / waiting_approval queue items). */
  holders: Array<ItemLike & { taskId: number }>;
  slotLimit: number;
  /** Epoch ms the active restart wait began, or null. */
  restartWaitStartedAt: number | null;
  now: number;
}

const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString());

/**
 * Decide why a picked task has not started. Pure, so every case is testable.
 *
 * @param input - State read from the database. / DB から読んだ状態
 * @returns The reason, or null while an agent is executing the task. / 待ちの理由（実行中なら null）
 */
export function decideNextUpWaitReason(input: NextUpWaitInput): NextUpWaitReason | null {
  const { taskId, ownItem, executingTaskIds, holders, now } = input;
  if (executingTaskIds.has(taskId)) return null;

  const others = holders.filter((h) => h.taskId !== taskId);
  const blockingTaskIds = others.map((h) => h.taskId);
  const holderStuck = others.some(
    (h) => !executingTaskIds.has(h.taskId) && now - h.updatedAt > PREPARING_STUCK_MS,
  );

  if (ownItem?.status === 'waiting_approval') {
    return {
      kind: 'awaiting_approval',
      blockingTaskIds: [],
      since: iso(ownItem.updatedAt),
      needsAction: true,
    };
  }
  if (ownItem?.status === 'running') {
    return {
      kind: 'preparing',
      blockingTaskIds: [],
      since: iso(ownItem.updatedAt),
      needsAction: now - ownItem.updatedAt > PREPARING_STUCK_MS,
    };
  }
  if (input.restartWaitStartedAt != null) {
    return {
      kind: 'restart_wait',
      blockingTaskIds,
      since: iso(input.restartWaitStartedAt),
      needsAction: holderStuck || now - input.restartWaitStartedAt > RESTART_WAIT_STUCK_MS,
    };
  }
  if (others.length >= input.slotLimit) {
    return {
      kind: 'slot_full',
      blockingTaskIds,
      since: iso(ownItem?.updatedAt),
      needsAction: holderStuck,
    };
  }
  if (ownItem?.status === 'queued') {
    return {
      kind: 'dispatch_pending',
      blockingTaskIds: [],
      since: iso(ownItem.updatedAt),
      needsAction: now - ownItem.updatedAt > DISPATCH_STUCK_MS,
    };
  }
  return { kind: 'unknown', blockingTaskIds: [], since: null, needsAction: false };
}

const LIVE_ITEM_STATUSES = ['queued', 'running', 'waiting_approval'];
const HOLDER_STATUSES = ['running', 'waiting_approval'];
const EXECUTING_STATUSES = ['pending', 'running', 'waiting_for_input'];

/**
 * Read the state once and decide the reason for each picked task. An empty map
 * on any read failure: the card then shows 「理由不明」 rather than a guess.
 *
 * @param prisma - Prisma client. / Prisma クライアント
 * @param pickedTaskIds - Head and companion picks of running themes. / 選ばれているタスク
 * @param now - Clock override for tests. / 現在時刻
 * @returns Reason per task id (absent while executing). / タスクごとの待ちの理由
 */
export async function loadNextUpWaitReasons(
  prisma: PrismaClient,
  pickedTaskIds: number[],
  now: number = Date.now(),
): Promise<Map<number, NextUpWaitReason>> {
  const reasons = new Map<number, NextUpWaitReason>();
  if (pickedTaskIds.length === 0) return reasons;
  try {
    const items = await prisma.workflowQueueItem.findMany({
      where: { status: { in: LIVE_ITEM_STATUSES }, themeId: { not: null } },
      select: { taskId: true, status: true, updatedAt: true },
    });
    const executions = await prisma.agentExecution.findMany({
      where: { status: { in: EXECUTING_STATUSES } },
      select: { session: { select: { config: { select: { taskId: true } } } } },
    });
    const { limit } = await resolveAutoRunMaxConcurrency(prisma);
    const executingTaskIds = new Set(executions.map((e) => e.session.config.taskId));
    const toItem = (i: (typeof items)[number]) => ({
      taskId: i.taskId,
      status: i.status,
      updatedAt: new Date(i.updatedAt).getTime(),
    });
    const holders = items.filter((i) => HOLDER_STATUSES.includes(i.status)).map(toItem);
    const restartWaitStartedAt = getRestartWaitStartedAt(now);
    for (const taskId of pickedTaskIds) {
      const own = items.find((i) => i.taskId === taskId);
      const reason = decideNextUpWaitReason({
        taskId,
        ownItem: own ? toItem(own) : null,
        executingTaskIds,
        holders,
        slotLimit: limit,
        restartWaitStartedAt,
        now,
      });
      if (reason) reasons.set(taskId, reason);
    }
    return reasons;
  } catch {
    return reasons;
  }
}
