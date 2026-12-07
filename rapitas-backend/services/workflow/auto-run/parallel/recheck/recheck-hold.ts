/**
 * recheck-hold
 *
 * Records why the implementer re-check holds a task (task 1572): the
 * `parallel_recheck_held` WorkflowTransition row and the cycle-log line, and
 * builds the skipped result the runner re-queues on. The row and the log are
 * kept under separate conditions (F2): the row is compared with the newest
 * stored row, so a failed write is retried on the next evaluation; the log is
 * compared with the in-memory logged signature, so it appears once per reason.
 * A hold that keeps being re-evaluated also logs its reason and age every five
 * minutes (task 1831), to the cycle log only: a transition row would count as
 * progress and postpone the hang backstop.
 * Not responsible for deciding whether to hold.
 */
import { createLogger } from '../../../../../config/logger';
import { logCycleEvent } from '../../../../observability';
import type { WorkflowAdvanceResult } from '../../../workflow-agent-executor';
import type { RoleTransition, WorkflowStatus } from '../../../workflow-types';
import {
  RECHECK_HELD_CAUSE,
  getRecheckHold,
  heldSignature,
  markRecheckHoldLogged,
  readLastHeldSignature,
  setRecheckHold,
} from './recheck-state';

const log = createLogger('workflow:parallel-recheck');

/** Why a task is held. */
export interface HoldInput {
  opponentTaskId: number | null;
  reason: string;
  detail: string;
  files: string[];
  exempt: boolean;
  /** What the task lacks to start at all (task 1574). / 開始に欠けているもの */
  missing?: 'slot' | 'running_item';
  /**
   * Tasks it was being compared with when no single opponent is named; reported
   * by the periodic record only, never part of the signature. / 比較していたタスク
   */
  comparedTaskIds?: number[];
}

/** Facts of the advance being held. */
export interface HoldContext {
  taskId: number;
  themeId: number | null;
  transition: RoleTransition;
  currentStatus: WorkflowStatus;
  prisma: unknown;
  now: () => number;
}

/**
 * A hold with no opponent; never exempt from the tenure wall.
 *
 * @param reason - Reason id / 理由
 * @param detail - Human-readable detail / 詳細
 * @returns Hold input / 保留の内容
 */
export function noOpponent(reason: string, detail: string): HoldInput {
  return { opponentTaskId: null, reason, detail, files: [], exempt: false };
}

type CreateModel = { create?: (a: unknown) => Promise<unknown> };

const SIGNAL_INTERVAL_MS = 5 * 60 * 1000;
const signals = new Map<number, { startedAt: number; lastSignalAt: number }>();

/**
 * Refresh the hold table and, once per interval, log that the task is still held.
 *
 * NOTE: stays synchronous so two evaluations of one task cannot both pass the
 * interval check.
 */
function refreshHold(ctx: HoldContext, h: HoldInput): void {
  const now = ctx.now();
  const prev = getRecheckHold(ctx.taskId); // before setRecheckHold overwrites lastEvaluatedAt
  setRecheckHold(ctx.taskId, h.exempt, now);
  const signal = signals.get(ctx.taskId);
  // The hold entry outlives a run that stopped being evaluated, so a long gap is a new hold.
  if (!prev || !signal || now - prev.lastEvaluatedAt > 2 * SIGNAL_INTERVAL_MS) {
    signals.set(ctx.taskId, { startedAt: now, lastSignalAt: now });
    return;
  }
  if (now - signal.lastSignalAt < SIGNAL_INTERVAL_MS) return;
  signal.lastSignalAt = now;
  logCycleEvent('task.deferred', {
    cause: 'parallel_recheck_still_held',
    task: ctx.taskId,
    theme: ctx.themeId ?? undefined,
    opponent: h.opponentTaskId,
    comparedTaskIds: h.comparedTaskIds ?? [],
    reason: h.reason,
    holdMs: now - signal.startedAt,
    files: h.files.slice(0, 20),
    ...(h.missing ? { missing: h.missing } : {}),
    msg: 'implementer still held',
  });
}

/**
 * Hold the implementer: record the reason (row and log, see the file header)
 * and return the skipped result.
 *
 * @param ctx - The advance being held / 対象
 * @param markAt - Time of the task's mark (ms); older held rows are ignored / 印の時刻
 * @param h - Why it is held / 保留の理由
 * @returns Early-return result for the orchestrator / 早期終了の結果
 */
export async function holdImplementer(
  ctx: HoldContext,
  markAt: number | null,
  h: HoldInput,
): Promise<{ done: true; result: WorkflowAdvanceResult; hold: HoldInput }> {
  const { taskId, prisma } = ctx;
  const signature = heldSignature(h.opponentTaskId, h.reason, h.files);
  refreshHold(ctx, h);

  let stored: string | null = null;
  let storedRead = true;
  try {
    stored = await readLastHeldSignature(prisma, taskId, markAt);
  } catch (err) {
    // Unknown what is stored: writing now could duplicate; the next evaluation retries.
    storedRead = false;
    log.warn({ err, taskId }, '[parallel-recheck] held signature read failed');
  }

  if (storedRead && stored !== signature) {
    const model = (prisma as { workflowTransition?: CreateModel } | null)?.workflowTransition;
    try {
      if (typeof model?.create !== 'function') throw new Error('workflowTransition.create missing');
      await model.create({
        data: {
          taskId,
          fromStatus: ctx.currentStatus,
          toStatus: ctx.currentStatus,
          actor: 'system',
          cause: RECHECK_HELD_CAUSE,
          metadata: JSON.stringify({
            opponentTaskId: h.opponentTaskId,
            reason: h.reason,
            detail: h.detail.slice(0, 300),
            files: h.files.slice(0, 50),
            signature,
            exemptFromTenure: h.exempt,
            ...(h.missing ? { missing: h.missing } : {}),
          }),
        },
      });
    } catch (err) {
      log.warn({ err, taskId }, '[parallel-recheck] held row write failed — retried next time');
    }
  }

  if (storedRead && stored === signature) {
    // Already recorded (e.g. before a restart): align memory, log nothing.
    markRecheckHoldLogged(taskId, signature);
  } else if (getRecheckHold(taskId)?.loggedSignature !== signature) {
    logCycleEvent('task.deferred', {
      cause: 'parallel_recheck_hold',
      task: taskId,
      theme: ctx.themeId ?? undefined,
      opponent: h.opponentTaskId,
      reason: h.reason,
      files: h.files.slice(0, 20),
      ...(h.missing ? { missing: h.missing } : {}),
      msg: h.missing
        ? 'implementer held — task lacks a theme slot or a running queue item'
        : 'implementer held — re-check found a collision with a running task',
    });
    markRecheckHoldLogged(taskId, signature);
    log.info(
      { taskId, opponent: h.opponentTaskId, reason: h.reason, files: h.files.slice(0, 5) },
      '[parallel-recheck] holding implementer',
    );
  }

  const who = h.opponentTaskId != null ? `task ${h.opponentTaskId}` : 'the re-check';
  const files = h.files.length > 0 ? `: ${h.files.slice(0, 3).join(', ')}` : '';
  return {
    done: true,
    hold: h,
    result: {
      success: true,
      skipped: true,
      role: ctx.transition.role,
      status: ctx.currentStatus,
      held: `parallel re-check waits on ${who} (${h.reason}${files})`,
      // Task 1600: only a wait on a named opponent can tell when it ends, so only that one parks.
      ...(h.opponentTaskId != null && h.exempt
        ? { holdKind: 'recheck' as const, holdPeerTaskIds: [h.opponentTaskId], holdFiles: h.files }
        : {}),
    },
  };
}
