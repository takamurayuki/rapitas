/**
 * workflow-runner-hold-result
 *
 * Settles a phase advance that was held (`skipped`) or failed, for the runner's
 * item loop. A hold that names who it waits on — a re-check opponent, an open
 * auto-PR or an unfinished prerequisite (task 1600) — parks the queue item and
 * gives the theme slot back, so the slot goes to a task that can progress. A
 * prerequisite refusal that cannot park is re-queued without spending a retry
 * (task 1785). Any other hold is re-queued and any other failure retried. Split
 * out of workflow-runner-item-loop.ts (file-size limit). Not responsible for
 * deciding to hold, nor for unparking (selection does that).
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import type { WorkflowAdvanceResult } from './workflow-agent-executor';
import type { QueueItem } from './workflow-queue';
import type { GuardedQueue } from './workflow-runner-queue-guard';
import { logPhaseFailure } from './workflow-runner-item-helpers';
import {
  handleWallClockTimeoutFailure,
  isWallClockTimeoutError,
  type WallClockHaltDeps,
} from './wall-clock-repeat-halt';
import { breakWallClockStreak } from './wall-clock-streak';
import { isParkableResult, type ParkMark } from './auto-run/parallel/parked-mark';
import { parkAndReleaseSlot, type ParkReleaseDeps } from './auto-run/parallel/park-release';
import { releaseThemeSlot } from './auto-run/parallel/theme-active-set';
import { resolveThemeSlot } from './auto-run/parallel/slot/theme-slot-policy';

const log = createLogger('workflow-runner');

/** What the loop hands over. */
export interface HoldSettleContext {
  queue: GuardedQueue;
  item: QueueItem;
  /** The workflowStatus the phase ran from; recorded unchanged. / 実行したときの状態 */
  currentStatus: string;
  broadcast: (itemId: number, taskId: number, event: string, phase: string) => void;
}

/** Collaborators, injectable for tests. */
export interface HoldSettleDeps extends ParkReleaseDeps {
  prisma?: PrismaClient;
  park?: typeof parkAndReleaseSlot;
  now?: () => Date;
  wallClockNotify?: WallClockHaltDeps['notify'];
}

async function defaultPrisma(): Promise<PrismaClient> {
  const { prisma } = await import('../../config');
  return prisma as unknown as PrismaClient;
}

/** The mark for a hold that names who it waits on, or null when it does not. */
function markOf(result: WorkflowAdvanceResult, now: Date): ParkMark | null {
  const kind = result.holdKind;
  if (!kind) return null;
  if (kind === 'dependency' ? result.success : !result.skipped) return null;
  const peerTaskIds = result.holdPeerTaskIds ?? [];
  const peerPrNumbers = result.holdPeerPrNumbers ?? [];
  if (kind === 'recheck' && peerTaskIds.length === 0) return null;
  if (kind === 'overlap' && peerPrNumbers.length === 0) return null;
  return {
    kind,
    peerTaskIds,
    peerPrNumbers,
    files: result.holdFiles ?? [],
    since: now.toISOString(),
    until: result.holdUntil ?? null,
    reason: (result.held ?? result.error ?? kind).slice(0, 300),
  };
}

/**
 * Try to park the item and give its theme slot back.
 *
 * @returns `handled` when the loop must stop here, `fallback` for the legacy path
 */
async function tryPark(
  ctx: HoldSettleContext,
  result: WorkflowAdvanceResult,
  deps: HoldSettleDeps,
): Promise<'handled' | 'fallback'> {
  const mark = markOf(result, (deps.now ?? (() => new Date()))());
  // NOTE: CI repair items park too (task 1877) — held for an overlap, one kept its slot for over an
  // hour and stopped every other selection of the theme. Its repair state is carried by the mark.
  if (!mark) return 'fallback';
  try {
    const prisma = deps.prisma ?? (await defaultPrisma());
    const row = (await prisma.workflowQueueItem.findFirst({
      where: { id: ctx.item.id },
      select: { themeId: true, result: true },
    })) as { themeId: number | null; result: string | null } | null;
    if (row?.themeId == null) return 'fallback';
    // Only the keys allowed for this kind may stay beside the mark.
    if (!isParkableResult(row.result, mark.kind)) return 'fallback';
    const outcome = await (deps.park ?? parkAndReleaseSlot)(
      prisma,
      {
        taskId: ctx.item.taskId,
        themeId: row.themeId,
        itemId: ctx.item.id,
        workflowStatus: ctx.currentStatus,
        mark,
        // The runner owns a running item; a stop that cancelled it first wins.
        fromStatuses: ['running'],
        // Keeps the acquisition's value beside the mark; refuses a result changed since the read.
        expectedResult: row.result,
      },
      deps,
    );
    if (outcome === 'not_member') return 'fallback';
    if (outcome === 'not_queued') {
      // A result written since the read ends here too: a still-running item would be
      // stranded unless the legacy path re-queues it.
      const latest = await prisma.workflowQueueItem.findFirst({
        where: { id: ctx.item.id },
        select: { status: true },
      });
      return latest?.status === 'running' ? 'fallback' : 'handled';
    }
    if (outcome === 'parked') {
      ctx.broadcast(ctx.item.id, ctx.item.taskId, 'execution_requeued', ctx.currentStatus);
    }
    return 'handled';
  } catch (err) {
    log.warn({ err, taskId: ctx.item.taskId }, '[WorkflowRunner] park failed — re-queuing');
    return 'fallback';
  }
}

/**
 * A prerequisite refusal that could not park: back to `queued` with no retry spent, and the task's
 * own slot given back so the prerequisite can be selected. No mark is written — dequeue and the
 * repair gates derive the wait from the dependency itself (slot/dependency-wait.ts).
 */
async function requeueDependencyWait(ctx: HoldSettleContext, deps: HoldSettleDeps): Promise<void> {
  const { queue, item, currentStatus } = ctx;
  // Only a write that applied proves the item is still ours; a stop that won keeps its slot logic.
  if (!(await queue.updateStatus(item.id, 'queued', { currentPhase: currentStatus }))) return;
  ctx.broadcast(item.id, item.taskId, 'execution_requeued', currentStatus);
  log.info(
    { taskId: item.taskId, phase: currentStatus },
    '[WorkflowRunner] Waiting on a prerequisite — re-queued without spending a retry',
  );
  try {
    const prisma = deps.prisma ?? (await defaultPrisma());
    const slot = await resolveThemeSlot(prisma, item.taskId);
    // A subtask's slot belongs to its parent.
    if (slot.kind === 'enrolled' && slot.parentId == null) {
      await releaseThemeSlot(prisma, slot.themeId, item.taskId, 'released');
    }
  } catch (err) {
    // The item keeps its slot, is claimed again, and the refusal retries the park.
    log.warn({ err, taskId: item.taskId }, '[WorkflowRunner] dependency slot release failed');
  }
}

/**
 * Settle a held or failed advance. Returns false for a successful, non-held
 * advance, which the loop continues with.
 *
 * @param ctx - Loop state / ループの状態
 * @param result - The advance result / フェーズの結果
 * @param deps - Test overrides / テスト用差し替え
 * @returns True when the item was settled and the loop must stop / 処理済みなら true
 */
export async function settleHeldOrFailedAdvance(
  ctx: HoldSettleContext,
  result: WorkflowAdvanceResult,
  deps: HoldSettleDeps = {},
): Promise<boolean> {
  const { queue, item, currentStatus } = ctx;
  if (!result.skipped && result.success) {
    // Task 1715: a run that ended any other way cuts the timeout streak.
    if (!result.holdKind) await breakWallClockStreak(item.taskId, currentStatus, deps.prisma);
    return false;
  }
  if ((await tryPark(ctx, result, deps)) === 'handled') return true;
  // Task 1785: waiting for a prerequisite is not a failure, whether or not it could park.
  if (!result.success && result.holdKind === 'dependency') {
    await requeueDependencyWait(ctx, deps);
    return true;
  }

  // Another trigger already holds the task's execution lock and is
  // running this phase (the per-task mutex collapsed a duplicate). Do NOT
  // fail the item — return it to the queue so the next poll re-checks
  // once the in-flight phase has advanced the workflowStatus.
  if (result.skipped) {
    log[result.held ? 'debug' : 'info'](
      { taskId: item.taskId, phase: currentStatus, held: result.held },
      result.held
        ? `[WorkflowRunner] Implementer held (${result.held}) — re-queuing item`
        : '[WorkflowRunner] Phase already running elsewhere — re-queuing item',
    );
    if (await queue.updateStatus(item.id, 'queued', { currentPhase: currentStatus })) {
      ctx.broadcast(item.id, item.taskId, 'execution_requeued', currentStatus);
    }
    return true;
  }

  // Task 2023: a failure inside the "no change" shortcut hands the task to the planner.
  const { requeueShortcutFailure } = await import('./no-change-shortcut/withdraw');
  const requeued = () => ctx.broadcast(item.id, item.taskId, 'execution_requeued', 'research_done');
  const held = () => ctx.broadcast(item.id, item.taskId, 'execution_failed', currentStatus);
  if (await requeueShortcutFailure(queue, item, currentStatus, requeued, held)) return true;

  // Surface WHY the phase failed. This used to be swallowed — only the
  // generic "Max retries (3) exceeded" surfaced — which hid root causes
  // like "role has no agent assigned" behind a silent retry loop.
  logPhaseFailure(log, item.taskId, currentStatus, result);
  // Task 1715: the second wall-clock timeout in a row for this phase halts the task
  // instead of re-queuing a third identical run (1693 burned four runs in two hours).
  if (!isWallClockTimeoutError(result.error)) {
    if (!result.holdKind) await breakWallClockStreak(item.taskId, currentStatus, deps.prisma);
  } else {
    const startedAt = item.startedAt ? new Date(item.startedAt).getTime() : null;
    const { halted } = await handleWallClockTimeoutFailure(
      {
        taskId: item.taskId,
        phase: currentStatus,
        error: result.error,
        durationMs:
          startedAt == null
            ? null
            : Math.max(0, (deps.now?.() ?? new Date()).getTime() - startedAt),
        outputTail: result.output ?? null,
      },
      { prisma: deps.prisma, now: deps.now, notify: deps.wallClockNotify },
    );
    if (halted) {
      // 'cancelled' like the halt guard: no retry is consumed; the release re-enqueues.
      await queue.updateStatus(item.id, 'cancelled', {
        errorMessage: result.error ?? undefined,
        currentPhase: currentStatus,
      });
      ctx.broadcast(item.id, item.taskId, 'execution_failed', currentStatus);
      return true;
    }
  }
  // Persist the reason on the queue item so it is visible after retries.
  const outcome = await queue.retryIfPossible(item.id, result.error ?? undefined);
  if (outcome !== 'superseded') {
    const event = outcome === 'retried' ? 'execution_retrying' : 'execution_failed';
    ctx.broadcast(item.id, item.taskId, event, currentStatus);
  }
  return true;
}
