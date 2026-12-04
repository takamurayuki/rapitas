/**
 * solo-drain
 *
 * Task 1777: an any-scoped task refused for 30 minutes stops new work on its
 * repository and starts alone once the running tasks end. Validates the open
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
import { repositoryThemeIds } from '../repository-peers';
import { activeTaskIds, readThemeActiveSet } from '../theme-active-set';
import { readOpenSoloWaits, writeSoloWait, type SoloWait } from './solo-wait-state';
import {
  createPlanReader,
  isAnyScopedPlan,
  isSoloStartable,
  observeSoloWaits,
  type PlanReader,
  type RunningTasks,
} from './solo-wait-observe';

const log = createLogger('solo-drain');

/** A refusal this long old holds new work back. */
export const SOLO_DRAIN_AFTER_MS = 30 * 60_000;
/** Other themes evaluating this long with nothing running means the target cannot be selected. */
const DRAINED_LIMIT_MS = 5 * 60_000;
/** A longer silence between evaluations restarts that measurement. */
const DRAINED_GAP_MS = 60_000;

const TRANSIENT_REFUSALS: ReadonlySet<string> = new Set([
  'filter_error',
  PARKED_READ_FAILED,
  PARKED_CLAIM_LOST,
]);

// In memory only: a restart merely delays the release by up to five minutes.
const drainedClocks = new WeakMap<PrismaClient, Map<number, { first: number; last: number }>>();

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

/** Whether a running task has no way to finish: its theme stopped and nothing executes it. */
async function hasStalledBlocker(
  prisma: PrismaClient,
  running: ReadonlySet<number>,
): Promise<boolean> {
  for (const taskId of running) {
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { themeId: true } });
    if (task?.themeId == null) continue;
    const run = await prisma.themeAutoRun.findFirst({ where: { themeId: task.themeId } });
    if (run?.status === 'running') continue;
    const items = await prisma.workflowQueueItem.findMany({
      where: { taskId: { in: [taskId] }, status: 'running' },
      select: { id: true },
    });
    if (items.length === 0) return true;
  }
  return false;
}

/** True once other themes have kept finding nothing running for the limit. */
function drainedTooLong(prisma: PrismaClient, taskId: number, now: number): boolean {
  const clocks = drainedClocks.get(prisma) ?? new Map<number, { first: number; last: number }>();
  drainedClocks.set(prisma, clocks);
  const seen = clocks.get(taskId);
  const first = seen && now - seen.last <= DRAINED_GAP_MS ? seen.first : now;
  clocks.set(taskId, { first, last: now });
  return now - first >= DRAINED_LIMIT_MS;
}

async function endWait(
  prisma: PrismaClient,
  wait: SoloWait,
  reason: string,
  now: Date,
): Promise<void> {
  drainedClocks.get(prisma)?.delete(wait.taskId);
  await writeSoloWait(prisma, { ...wait, edge: 'ended', reason, now });
}

/** End every wait whose task started, left the any scope or can no longer start. */
async function validateWaits(
  prisma: PrismaClient,
  themeId: number,
  waits: SoloWait[],
  running: ReadonlySet<number>,
  plans: PlanReader,
  options: SoloDrainOptions,
  now: Date,
): Promise<SoloWait[]> {
  const kept: SoloWait[] = [];
  const ctx = {
    prisma,
    plans,
    selectingThemeId: themeId,
    scopeOverlap: options.scopeOverlap,
    parked: options.parked,
  };
  for (const wait of waits) {
    let reason: string | null = null;
    if (running.has(wait.taskId)) reason = 'started';
    else if (!(await isAnyScopedPlan((await plans([wait.taskId])).get(wait.taskId)))) {
      reason = 'not_any';
    } else if (!(await isSoloStartable(ctx, wait.taskId, wait.themeId))) reason = 'unstartable';
    if (reason) await endWait(prisma, wait, reason, now);
    else kept.push(wait);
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
  const open = await readOpenSoloWaits(prisma, setup.themeIds);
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
      : await validateWaits(
          prisma,
          themeId,
          open,
          (await loadRunning()).running,
          plans,
          options,
          now,
        );

  const target = waits
    .filter((w) => now.getTime() - w.since.getTime() >= SOLO_DRAIN_AFTER_MS)
    .sort((a, b) => a.since.getTime() - b.since.getTime() || a.taskId - b.taskId)[0];

  const observe = async (result: SelectionResult) => {
    await observeSoloWaits({
      prisma,
      plans,
      selectingThemeId: themeId,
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
  const normal: SoloPlan<T> = { pool: eligible, settle: guarded(themeId, observe) };
  if (!target) return normal;
  const { running } = await loadRunning();

  const refuse: SoloPlan<T> = {
    pool: [],
    settle: async (result) => result,
    refusal: {
      found: false,
      reason: 'parallel_conflict',
      rejected: eligible.map((c) => ({
        taskId: c.id,
        reason: 'solo_wait_drain',
        detail: `waiting for task ${target.taskId} to start alone`,
      })),
    },
  };
  if (running.size > 0) {
    drainedClocks.get(prisma)?.delete(target.taskId);
    if (!(await hasStalledBlocker(prisma, running))) return refuse;
    await endWait(prisma, target, 'blocker_stalled', now);
    return normal;
  }
  if (themeId !== target.themeId) {
    if (!drainedTooLong(prisma, target.taskId, now.getTime())) return refuse;
    await endWait(prisma, target, 'drained_not_started', now);
    return normal;
  }

  drainedClocks.get(prisma)?.delete(target.taskId);
  const only = eligible.filter((c) => c.id === target.taskId);
  if (only.length === 0) {
    await endWait(prisma, target, 'cannot_start_alone', now);
    return normal;
  }
  // `ended` is not written on a pick: the reservation or enqueue may still fail.
  const settleOnly = async (result: SelectionResult): Promise<SelectionResult> => {
    if (result.found || result.rejected?.some((r) => TRANSIENT_REFUSALS.has(r.reason))) {
      return result;
    }
    await endWait(prisma, target, 'cannot_start_alone', now);
    // The `solo_wait` reason keeps this one-task refusal out of the selection reuse.
    const note = { taskId: target.taskId, reason: 'solo_wait_cannot_start', detail: result.reason };
    return { ...result, rejected: [...(result.rejected ?? []), note] };
  };
  return { pool: only, settle: guarded(themeId, settleOnly) };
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
