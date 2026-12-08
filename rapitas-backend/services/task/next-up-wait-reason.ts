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
import { taskExecutionFilter } from '../workflow/auto-run/task-execution-sessions';
import { recordNeedsActionJudgment } from './next-up-needs-action-log';
import { loadPostSaveStates, postSaveReason, type PostSaveState } from './next-up-post-save';

/**
 * A queue item running with no agent for this long is treated as stuck. Long
 * enough for a phase hand-over that runs the verify gates (tsc, tests) without
 * an agent; 1806 sat in preparation for over 6 minutes before it was freed.
 */
export const PREPARING_STUCK_MS = 20 * 60_000;
/**
 * After the agent of this slot has finished, the hand-over (verify gates,
 * commit, PR) runs without an agent. The post-save gate alone takes several
 * minutes, so this is longer than the preparation limit.
 */
export const BETWEEN_PHASES_STUCK_MS = 30 * 60_000;
/** A pick whose own item stays queued this long with a free slot is stuck. */
export const DISPATCH_STUCK_MS = 15 * 60_000;
/** A restart wait drains running work; tasks run 30〜60 minutes, so beyond this it needs a look. */
export const RESTART_WAIT_STUCK_MS = 60 * 60_000;

/** What a picked-but-not-started task is waiting for. */
export type NextUpWaitKind =
  | 'slot_full'
  | 'restart_wait'
  | 'preparing'
  | 'between_phases'
  | 'post_save'
  | 'awaiting_approval'
  | 'dispatch_pending'
  | 'unknown';

/** Why a 「次に着手」 task has not started, as shown on its card. */
export interface NextUpWaitReason {
  kind: NextUpWaitKind;
  /** Only for `post_save`: whether the diff review has passed. */
  reviewStage?: PostSaveState['reviewStage'];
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
  /** The task's own live queue item, if any; createdAt is when it took the slot. */
  ownItem: (ItemLike & { status: string; createdAt?: number }) | null;
  /** Epoch ms the task's latest agent execution ended, or null. */
  lastAgentEndedAt?: number | null;
  /** Set while the work after a saved verify.md is running. */
  postSave?: PostSaveState | null;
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
  // Ahead of the slot readings, which would hide it under 「次の段階へ」 or 「理由不明」;
  // a queued item means the work is not running.
  if (input.postSave && ownItem?.status !== 'queued') return postSaveReason(input.postSave, now);
  // NOTE: An agent that already ended under this slot means preparation is over and the
  // task is between phases (gates, commit, PR); counting from the slot start mislabelled
  // 1806 as stuck in preparation on 2026-12-07.
  const slotStart = ownItem?.createdAt ?? ownItem?.updatedAt;
  const ended = input.lastAgentEndedAt;
  if (ownItem?.status === 'running' && ended != null && slotStart != null && ended >= slotStart) {
    return {
      kind: 'between_phases',
      blockingTaskIds: [],
      since: iso(ended),
      needsAction: now - ended > BETWEEN_PHASES_STUCK_MS,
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
  return (await loadNextUpWaits(prisma, pickedTaskIds, now)).reasons;
}

/** Wait reasons plus the picks known to be executing. */
export interface NextUpWaits {
  reasons: Map<number, NextUpWaitReason>;
  /** Picks with an agent in flight; empty when the state could not be read. */
  executing: Set<number>;
}

/**
 * Like {@link loadNextUpWaitReasons}, but also says which picks are executing,
 * so a pick without a reason can be told apart from an unreadable one.
 *
 * @param prisma - Prisma client. / Prisma クライアント
 * @param pickedTaskIds - Head and companion picks of running themes. / 選ばれているタスク
 * @param now - Clock override for tests. / 現在時刻
 * @returns Reasons and executing picks. / 待ちの理由と実行中のタスク
 */
export async function loadNextUpWaits(
  prisma: PrismaClient,
  pickedTaskIds: number[],
  now: number = Date.now(),
): Promise<NextUpWaits> {
  const reasons = new Map<number, NextUpWaitReason>();
  const executing = new Set<number>();
  if (pickedTaskIds.length === 0) return { reasons, executing };
  try {
    const items = await prisma.workflowQueueItem.findMany({
      where: { status: { in: LIVE_ITEM_STATUSES }, themeId: { not: null } },
      select: { taskId: true, status: true, updatedAt: true, createdAt: true },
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
      createdAt: i.createdAt == null ? undefined : new Date(i.createdAt).getTime(),
    });
    const lastEnded = await loadLastAgentEndedAt(prisma, pickedTaskIds);
    const postSave = await loadPostSaveStates(prisma, pickedTaskIds);
    const holders = items.filter((i) => HOLDER_STATUSES.includes(i.status)).map(toItem);
    const restartWaitStartedAt = getRestartWaitStartedAt(now);
    for (const taskId of pickedTaskIds) {
      const own = items.find((i) => i.taskId === taskId);
      const waitInput: NextUpWaitInput = {
        taskId,
        ownItem: own ? toItem(own) : null,
        lastAgentEndedAt: lastEnded.get(taskId) ?? null,
        postSave: postSave.get(taskId) ?? null,
        executingTaskIds,
        holders,
        slotLimit: limit,
        restartWaitStartedAt,
        now,
      };
      const reason = decideNextUpWaitReason(waitInput);
      // NOTE: The judgment is kept nowhere else; a restart-time 要対応 on 1848 (2026-12-08) could not be explained.
      recordNeedsActionJudgment(waitInput, reason);
      if (reason) reasons.set(taskId, reason);
      else executing.add(taskId);
    }
    return { reasons, executing };
  } catch {
    return { reasons: new Map(), executing: new Set() };
  }
}

/**
 * When each task's latest agent execution ended, matched through the session
 * config as for the executing set. A failed read gives an empty map, which
 * keeps the 「準備中」 reading.
 *
 * @param prisma - Prisma client. / Prisma クライアント
 * @param taskIds - Picked tasks. / 選ばれているタスク
 * @returns Epoch ms per task id. / タスクごとの終了時刻
 */
async function loadLastAgentEndedAt(
  prisma: PrismaClient,
  taskIds: number[],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  try {
    // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
    const ofTasks = await taskExecutionFilter(prisma, taskIds);
    if (!ofTasks) return out;
    const rows = await prisma.agentExecution.findMany({
      where: { completedAt: { not: null }, ...ofTasks },
      orderBy: { completedAt: 'desc' },
      take: 50,
      select: { completedAt: true, session: { select: { config: { select: { taskId: true } } } } },
    });
    for (const r of rows) {
      const id = r.session.config.taskId;
      if (r.completedAt && !out.has(id)) out.set(id, new Date(r.completedAt).getTime());
    }
  } catch {
    // Empty on failure: the card falls back to the preparation reading.
  }
  return out;
}
