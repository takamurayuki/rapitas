/**
 * solo-drain
 *
 * Task 1777: an any-scoped task refused for 30 minutes stops new work on its
 * repository and starts alone once the running tasks end. Task 1901: that hold
 * is limited, after which the wait is postponed and holds again later. Validates the open
 * waits, decides what a selection may pick from, and observes its outcome.
 * Never stops a running task. Any failure leaves selection as it was (safety is the filter's job).
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { createLogger } from '../../../../../config/logger';
// Namespace import: tests mock auto-run-concurrency with only the exports they use.
import * as concurrency from '../../auto-run-concurrency';
import type { ScopeOverlapContext, SelectionResult } from '../../auto-run-selection-types';
import { PARKED_CLAIM_LOST, PARKED_READ_FAILED } from '../parked-selection';
import { loadRecheckPeerTaskIds, type ParkInputDeps } from '../parked-item';
import {
  clearDrainedClock,
  decideDrain,
  drainedTooLong,
  hasDrainedTooLong,
  hasStalledBlocker,
} from './solo-drain-release';
import { findSoloBlocker, type SoloBlocker } from './solo-startable';
import { repositoryThemeIds } from '../repository-peers';
import { activeTaskIds, readThemeActiveSet } from '../theme-active-set';
import {
  readSoloWaitHistory,
  SOLO_LIMIT_REASON,
  writeSoloWait,
  type SoloWait,
} from './solo-wait-state';
import {
  createPlanReader,
  isAnyScopedPlan,
  observeSoloWaits,
  type PlanReader,
  type RunningTasks,
} from './solo-wait-observe';

const log = createLogger('solo-drain');

export { SOLO_DRAIN_AFTER_MS } from './solo-drain-release';

const TRANSIENT_REFUSALS: ReadonlySet<string> = new Set([
  'filter_error',
  PARKED_READ_FAILED,
  PARKED_CLAIM_LOST,
]);

/** What the solo wait allows one selection to do. */
export interface SoloPlan<T> {
  /** Set when nothing may be picked. / 何も選んではいけない場合の結果 */
  refusal?: SelectionResult;
  /** Candidates the walk may pick from. / 選んでよい候補 */
  pool: T[];
  /** Record what the walk's outcome says; returns the result to report. / 走査後の記録 */
  settle: (result: SelectionResult) => Promise<SelectionResult>;
}

/** Inputs of {@link planSoloDrain}. */
export interface SoloDrainOptions {
  scopeOverlap?: ScopeOverlapContext;
  parked?: ParkInputDeps;
  /** Clock override for tests. / テスト用の時計 */
  now?: () => Date;
  /** Task 2098: same refusals and pool, but no wait row or clock changes. / 読み取り専用 */
  readOnly?: boolean;
}

interface Setup {
  themeIds: number[];
  cwd: string | null;
  perThemeLimit: number;
}

/** Null when nothing can run in parallel here (or a partial test client). */
async function readSetup(prisma: PrismaClient, themeId: number): Promise<Setup | null> {
  const client = prisma as unknown as Record<string, Record<string, unknown> | undefined>;
  const needed: Array<[string, string]> = [
    ['workflowTransition', 'findMany'],
    ['workflowTransition', 'create'],
    ['workflowFile', 'findMany'],
    ['themeAutoRun', 'findFirst'],
    ['workflowQueueItem', 'findMany'],
    ['theme', 'findMany'],
  ];
  if (needed.some(([m, fn]) => typeof client[m]?.[fn] !== 'function')) return null;
  const perTheme = await concurrency.resolveAutoRunMaxConcurrencyPerTheme(prisma);
  const global = await concurrency.resolveAutoRunMaxConcurrency(prisma);
  if (global.limit < 2) return null;
  const repo = await repositoryThemeIds(prisma, themeId, undefined, { strict: true });
  if (perTheme.effective < 2 && repo.themeIds.length < 2) return null;
  return { themeIds: repo.themeIds, cwd: repo.cwd, perThemeLimit: perTheme.effective };
}

async function endWait(
  prisma: PrismaClient,
  wait: SoloWait,
  reason: string,
  now: Date,
  blocker?: SoloBlocker,
): Promise<void> {
  clearDrainedClock(prisma, wait.taskId);
  await writeSoloWait(prisma, { ...wait, ...blocker, edge: 'ended', reason, now });
}

/** End every wait whose task started, left the any scope or can no longer start. */
async function validateWaits(
  prisma: PrismaClient,
  waits: SoloWait[],
  running: ReadonlySet<number>,
  plans: PlanReader,
  options: SoloDrainOptions,
  now: Date,
): Promise<SoloWait[]> {
  const kept: SoloWait[] = [];
  const ctx = { prisma, plans, scopeOverlap: options.scopeOverlap, parked: options.parked };
  for (const wait of waits) {
    let reason: string | null = null;
    let blocker: SoloBlocker | null = null;
    if (running.has(wait.taskId)) reason = 'started';
    else if (!(await isAnyScopedPlan((await plans([wait.taskId])).get(wait.taskId)))) {
      reason = 'not_any';
    } else if ((blocker = await findSoloBlocker(ctx, wait.taskId, wait.themeId))) {
      reason = 'unstartable';
    }
    if (!reason) kept.push(wait);
    else if (!options.readOnly) {
      await endWait(prisma, wait, reason, now, blocker ?? undefined);
    }
  }
  return kept;
}

async function buildPlan<T extends { id: number }>(
  prisma: PrismaClient,
  themeId: number,
  eligible: T[],
  options: SoloDrainOptions,
): Promise<SoloPlan<T> | null> {
  const setup = await readSetup(prisma, themeId);
  if (!setup) return null;
  const now = (options.now ?? (() => new Date()))();
  const plans = createPlanReader(prisma);
  const { open, lastLimitedAt } = await readSoloWaitHistory(prisma, setup.themeIds);
  // NOTE: lazy — a tick with no open wait and no any-scoped candidate must add no task reads.
  let runningRead: Promise<RunningTasks> | undefined;
  const loadRunning = () =>
    (runningRead ??= (async () => ({
      own: new Set(activeTaskIds(await readThemeActiveSet(prisma, themeId))),
      running: await loadRecheckPeerTaskIds(prisma, themeId),
    }))());
  const waits =
    open.length === 0
      ? []
      : await validateWaits(prisma, open, (await loadRunning()).running, plans, options, now);

  const decision = decideDrain(waits, now.getTime(), lastLimitedAt);
  const target = decision.alone;
  const readOnly = options.readOnly === true;
  const end = async (wait: SoloWait, reason: string): Promise<void> => {
    if (!readOnly) await endWait(prisma, wait, reason, now);
  };
  const resetClock = (taskId: number): void => {
    if (!readOnly) clearDrainedClock(prisma, taskId);
  };
  const drained = readOnly ? hasDrainedTooLong : drainedTooLong;

  const observe = async (result: SelectionResult) => {
    await observeSoloWaits({
      prisma,
      plans,
      scopeOverlap: options.scopeOverlap,
      parked: options.parked,
      candidateIds: eligible.map((c) => c.id),
      result,
      waitingIds: new Set(waits.map((w) => w.taskId)),
      loadRunning,
      perThemeLimit: setup.perThemeLimit,
      cwd: setup.cwd,
      now,
    });
    return result;
  };
  const keep = async (result: SelectionResult) => result;
  const normal: SoloPlan<T> = {
    pool: eligible,
    settle: readOnly ? keep : guarded(themeId, observe),
  };
  if (!target) return normal;
  const { running } = await loadRunning();

  const refuse = (waiting: SoloWait): SoloPlan<T> => ({
    pool: [],
    settle: async (result) => result,
    refusal: {
      found: false,
      reason: 'parallel_conflict',
      rejected: eligible.map((c) => ({
        taskId: c.id,
        reason: 'solo_wait_drain',
        detail: `waiting for task ${waiting.taskId} to start alone`,
      })),
    },
  });
  if (running.size > 0) {
    resetClock(target.taskId);
    // NOTE: The limit applies only while something runs — a drained repository starts the
    // target below, however old its wait is.
    for (const wait of decision.expired) await end(wait, SOLO_LIMIT_REASON);
    const { holding } = decision;
    if (!holding) return normal;
    if (!(await hasStalledBlocker(prisma, running))) return refuse(holding);
    await end(holding, 'blocker_stalled');
    return normal;
  }
  if (themeId !== target.themeId) {
    if (!drained(prisma, target.taskId, now.getTime())) return refuse(target);
    await end(target, 'drained_not_started');
    return normal;
  }

  resetClock(target.taskId);
  const only = eligible.filter((c) => c.id === target.taskId);
  if (only.length === 0) {
    await end(target, 'cannot_start_alone');
    return normal;
  }
  // `ended` is not written on a pick: the reservation or enqueue may still fail.
  const settleOnly = async (result: SelectionResult): Promise<SelectionResult> => {
    if (result.found || result.rejected?.some((r) => TRANSIENT_REFUSALS.has(r.reason))) {
      return result;
    }
    await end(target, 'cannot_start_alone');
    // The `solo_wait` reason keeps this one-task refusal out of the selection reuse.
    const note = { taskId: target.taskId, reason: 'solo_wait_cannot_start', detail: result.reason };
    return { ...result, rejected: [...(result.rejected ?? []), note] };
  };
  return { pool: only, settle: readOnly ? keep : guarded(themeId, settleOnly) };
}

/** A failed record never changes or loses the selection already made. */
function guarded(
  themeId: number,
  settle: (result: SelectionResult) => Promise<SelectionResult>,
): (result: SelectionResult) => Promise<SelectionResult> {
  return async (result) => {
    try {
      return await settle(result);
    } catch (err) {
      log.warn({ err, themeId }, 'solo-wait record failed — selection kept as it is');
      return result;
    }
  };
}

/**
 * Decide what the solo waits allow this selection to pick.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme being selected for / 選定中のテーマ
 * @param eligible - Ordered candidates / 並べ替え済みの候補
 * @param options - Open-PR context and test overrides / 判定の材料
 * @returns The allowed pool, or a refusal; unchanged selection on any failure / 選定の指示
 */
export async function planSoloDrain<T extends { id: number }>(
  prisma: PrismaClient,
  themeId: number,
  eligible: T[],
  options: SoloDrainOptions = {},
): Promise<SoloPlan<T>> {
  const unchanged: SoloPlan<T> = { pool: eligible, settle: async (result) => result };
  try {
    return (await buildPlan(prisma, themeId, eligible, options)) ?? unchanged;
  } catch (err) {
    log.warn({ err, themeId }, 'solo-drain unavailable — selecting as before');
    return unchanged;
  }
}
