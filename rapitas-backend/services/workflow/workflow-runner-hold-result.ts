/**
 * workflow-runner-hold-result
 *
 * Settles a phase advance that was held (`skipped`) or failed, for the runner's
 * item loop. A hold that names who it waits on — a re-check opponent, an open
 * auto-PR or an unfinished prerequisite (task 1600) — parks the queue item and
 * gives the theme slot back, so the slot goes to a task that can progress. Any
 * other hold is re-queued and any other failure retried, as before. Split out of
 * workflow-runner-item-loop.ts (file-size limit). Not responsible for deciding
 * to hold, nor for unparking (selection does that).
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

const log = createLogger('workflow-runner');

/**
 * Priority of a CI repair item. NOTE: mirrors CI_REPAIR_PRIORITY in
 * auto-run/ci-wait/ci-repair-admission.ts — not imported, to keep that module
 * graph out of the runner. A repair item is never parked: its admission lives in
 * `result`, which the park must not disturb.
 */
const CI_REPAIR_PRIORITY = 60;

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
  if (!mark || ctx.item.priority === CI_REPAIR_PRIORITY) return 'fallback';
  try {
    const prisma = deps.prisma ?? (await defaultPrisma());
    const row = (await prisma.workflowQueueItem.findFirst({
      where: { id: ctx.item.id },
      select: { themeId: true, result: true },
    })) as { themeId: number | null; result: string | null } | null;
    if (row?.themeId == null) return 'fallback';
    // Other state in result (a repair continuation) would be lost under the mark.
    if (!isParkableResult(row.result)) return 'fallback';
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
