/**
 * verify-post-save-wait
 *
 * Keeps the system-side waiting out of the verify phase's limit: the preparation
 * before the verifier starts (task 1860) and the waiting after an accepted
 * verify.md (task 1803). Owns the timer that moves between those limits and the
 * hand-off of a run still working at the post-save limit. Not responsible for
 * saving, reviewing or publishing, and it never stops or abandons a run.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import { getWorkflowLockTtlMs } from '../agents/execution-timeouts';
import { preparationLimitMs } from './workflow-stage-limit';
import { POST_SAVE_WAIT_PHASE } from './awaiting-ci';
import { POST_PHASE_GRACE_MS } from './queue-stall-policy';
import { breakWallClockStreak } from './wall-clock-streak';
import type { WorkflowAdvanceResult } from './workflow-types';

const log = createLogger('workflow-runner');

/** Only the verifier runs from this status, so no other phase's limit may change. */
const VERIFY_PHASE_STATUS = 'in_progress';
/** A task in one of these is settled by the scheduler's ordinary branches. */
const SETTLED_TASK_STATUSES = ['done', 'blocked', 'failed', 'completed'];

/** Timer functions, injectable for tests. */
export interface BackstopTimers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

/** Optional behaviour of a phase race. */
export interface PostSaveRaceOptions {
  /** workflowStatus the phase runs from. / 実行する段階 */
  phase?: string;
  /** Limit counted from the first accepted save. / 保存後の上限 */
  postSaveCapMs?: number;
  timers?: BackstopTimers;
}

const realTimers: BackstopTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const listeners = new Map<number, Set<() => void>>();
/** Released result -> settles when the run behind it ends. */
const releases = new WeakMap<object, Promise<void>>();
/** Task id -> number of its released runs that are still working. */
const detached = new Map<number, number>();

/**
 * Listen for accepted verify.md saves of a task.
 *
 * @param taskId - Task to watch. / 対象タスク
 * @param listener - Called on every save while subscribed. / 保存のたびに呼ぶ
 * @returns Unsubscribe. / 購読解除
 */
export function subscribeVerifySaved(taskId: number, listener: () => void): () => void {
  const set = listeners.get(taskId) ?? new Set<() => void>();
  listeners.set(taskId, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(taskId) === set) listeners.delete(taskId);
  };
}

/**
 * Announce that a verify.md of the task was accepted. Synchronous, so the limit is
 * switched before the caller reaches any further waiting.
 *
 * @param taskId - Task whose verify.md was saved. / 保存されたタスク
 */
export function notifyVerifySaved(taskId: number): void {
  for (const listener of [...(listeners.get(taskId) ?? [])]) listener();
}

/** The armed limits of one phase run. */
export interface PhaseBackstop {
  /**
   * The agent is about to start. `started` switches from the preparation limit to
   * the phase limit (first start only); `refused` means the preparation limit has
   * already passed; `ignored` changes nothing.
   */
  agentStarting(): 'started' | 'refused' | 'ignored';
  /** Clears the timer and the subscription. */
  dispose(): void;
}

/**
 * Arm the limits of one phase run. An `in_progress` run is first held to the
 * preparation limit, and the phase limit is counted from the agent's start; other
 * phases are held to the phase limit from the beginning. From the first save of an
 * `in_progress` run on, only the post-save limit applies. A save or start that
 * arrives after a limit fired, or after disposal, changes nothing.
 *
 * @param taskId - Task being advanced. / 進行中のタスク
 * @param phaseTimeoutMs - Phase limit. / 段階の上限
 * @param options - Phase, post-save limit and timers. / 段階・保存後の上限・タイマー
 * @param handlers - What to do when a limit is reached. / 各上限に達した時の処理
 * @returns The armed backstop. / 張った時計
 */
export function armPhaseBackstop(
  taskId: number,
  phaseTimeoutMs: number,
  options: PostSaveRaceOptions,
  handlers: {
    onTimeout: () => void;
    onPostSaveLimit: () => void;
    onPreparationTimeout: (limitMs: number) => void;
  },
): PhaseBackstop {
  const timers = options.timers ?? realTimers;
  const verifyPhase = options.phase === VERIFY_PHASE_STATUS;
  let state: 'preparing' | 'running' | 'saved' | 'overrun' | 'closed' = verifyPhase
    ? 'preparing'
    : 'running';
  let unsubscribe = () => {};
  const expire = () => {
    state = 'closed';
    unsubscribe();
    handlers.onTimeout();
  };
  const preparationMs = preparationLimitMs(getWorkflowLockTtlMs());
  let timer = verifyPhase
    ? timers.setTimeout(() => {
        state = 'overrun';
        unsubscribe();
        handlers.onPreparationTimeout(preparationMs);
      }, preparationMs)
    : timers.setTimeout(expire, phaseTimeoutMs);
  if (verifyPhase) {
    unsubscribe = subscribeVerifySaved(taskId, () => {
      // Only the first save counts: a re-save must not extend the wait.
      unsubscribe();
      timers.clearTimeout(timer);
      state = 'saved';
      timer = timers.setTimeout(
        handlers.onPostSaveLimit,
        options.postSaveCapMs ?? POST_PHASE_GRACE_MS,
      );
    });
  }
  return {
    agentStarting: () => {
      if (state === 'overrun') return 'refused';
      // A second start (provider fallback) must not extend the phase limit.
      if (state !== 'preparing') return 'ignored';
      state = 'running';
      timers.clearTimeout(timer);
      timer = timers.setTimeout(expire, phaseTimeoutMs);
      return 'started';
    },
    dispose: () => {
      // An overrun stays refused: the abandoned run may still try to start.
      if (state !== 'overrun') state = 'closed';
      unsubscribe();
      timers.clearTimeout(timer);
    },
  };
}

/**
 * Stop waiting for a run without stopping it. The task is recorded as detached
 * synchronously, before the caller can hand its slot to a new selection.
 *
 * @param taskId - Task whose run is left working. / 対象タスク
 * @param execution - The run still in progress. / 実行中の処理
 * @returns The result the race resolves with. / 競走の結果
 */
export function createPostSaveRelease(
  taskId: number,
  execution: Promise<unknown>,
): WorkflowAdvanceResult {
  detached.set(taskId, (detached.get(taskId) ?? 0) + 1);
  const finished = execution
    .then(
      () => {},
      (err: unknown) => log.warn({ err, taskId }, '[WorkflowRunner] Detached run failed'),
    )
    .finally(() => {
      const left = (detached.get(taskId) ?? 0) - 1;
      if (left > 0) detached.set(taskId, left);
      else detached.delete(taskId);
    });
  const result: WorkflowAdvanceResult = { success: true, role: 'verifier', status: 'in_progress' };
  releases.set(result, finished);
  log.warn(
    { taskId },
    '[WorkflowRunner] Post-save limit reached — no longer waiting; publication continues',
  );
  return result;
}

/**
 * @param result - A phase race result. / 競走の結果
 * @returns True when the run was left working past the post-save limit. / 手放した結果なら true
 */
export function isPostSaveRelease(result: WorkflowAdvanceResult): boolean {
  return releases.has(result);
}

/**
 * @returns Tasks whose released run is still working; selection must skip them. / 選定から除くタスクID
 */
export function detachedPostSaveTaskIds(): number[] {
  return [...detached.keys()];
}

/** What the runner hands over to settle a released run. */
export interface PostSaveReleaseContext {
  queue: {
    updateStatus: (
      id: number,
      status: string,
      extra?: { currentPhase?: string },
    ) => Promise<boolean>;
  };
  item: { id: number; taskId: number };
  /** The workflowStatus the phase ran from. / 実行した段階 */
  phase: string;
  result: WorkflowAdvanceResult;
  broadcast: (itemId: number, taskId: number, event: string, phase: string) => void;
  /** Runs once the detached run ends. / 切り離した処理の終了後 */
  onRunFinished?: () => void;
  prisma?: PrismaClient;
}

/**
 * Settle the queue item of a released run: completed, so the slot is free, but
 * marked so it never counts as finished work. The saved report also ends any
 * timeout streak, as a successful run does.
 *
 * @param ctx - Item, queue and callbacks. / 項目・キュー・通知
 */
export async function settlePostSaveRelease(ctx: PostSaveReleaseContext): Promise<void> {
  const { queue, item, phase } = ctx;
  if (ctx.onRunFinished) void releases.get(ctx.result)?.then(ctx.onRunFinished);
  const extra = { currentPhase: POST_SAVE_WAIT_PHASE };
  if (await queue.updateStatus(item.id, 'completed', extra)) {
    ctx.broadcast(item.id, item.taskId, 'workflow_completed', phase);
  }
  await breakWallClockStreak(item.taskId, phase, ctx.prisma);
}

/**
 * Whether the scheduler should free the slot of a handed-off item without counting
 * the task as finished or re-queuing it.
 *
 * @param item - Latest terminal queue item. / 直近の終了項目
 * @param task - Task state. / タスク状態
 * @returns True for a post_save_wait item of an unsettled task. / 解放すべきなら true
 */
export function isPostSaveWaitSlotRelease(
  item: { currentPhase?: string | null } | null | undefined,
  task: { status: string; workflowStatus?: string | null } | null | undefined,
): boolean {
  if (item?.currentPhase !== POST_SAVE_WAIT_PHASE || !task) return false;
  return !SETTLED_TASK_STATUSES.includes(task.status) && task.workflowStatus !== 'completed';
}

/** Forget every subscription and detached run (tests). */
export function resetPostSaveWait(): void {
  listeners.clear();
  detached.clear();
}
