/**
 * auto-run-wait-aging
 *
 * Task 1820: remembers since when an urgent/high candidate has been waiting in a theme's
 * selection and moves the ones past the threshold to the front of the order, so a task
 * returning from a park (task 1600) cannot take the slot ahead of them again and again.
 * Pure bookkeeping plus a cycle-log record; not responsible for the filter that may still
 * refuse an aged candidate (a refusal is recorded, not overridden).
 */
import { logCycleEvent } from '../../observability';
import { createLogger } from '../../../config/logger';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { fetchSelectionCandidates } from './tick/candidate-query';
import { priorityRank } from './auto-run-selection-rank';

const MIN_THRESHOLD_MS = 60_000;
// NOTE: 45 min equals MAX_TASK_WALL_MS (the longest a single head may hold its slot), so an
// aged task waits at most one full slot turn before it is looked at first.
const DEFAULT_THRESHOLD_MS = 2_700_000;

/** `${themeId}:${taskId}` → epoch ms of the first evaluation that saw the task eligible. */
const firstSeen = new Map<string, { at: number; rank: number; notified?: Set<string> }>();
let clock: () => number = Date.now;

/**
 * Wait threshold after which an urgent/high candidate is moved to the front.
 *
 * @returns Threshold in ms (env `AUTO_RUN_PRIORITY_AGING_MS`, floor 60 s) / 閾値(ms)
 */
export function agingThresholdMs(): number {
  const raw = parseInt(process.env.AUTO_RUN_PRIORITY_AGING_MS ?? '', 10);
  return Number.isFinite(raw) ? Math.max(MIN_THRESHOLD_MS, raw) : DEFAULT_THRESHOLD_MS;
}

/**
 * Test-only: replace the clock, or restore it and forget every wait.
 *
 * @param now - Replacement clock; omitted = reset / 差し替える時計
 */
export function resetWaitAging(now?: () => number): void {
  firstSeen.clear();
  lastHeadSkip.clear();
  lastObserve.clear();
  clock = now ?? Date.now;
}

/**
 * Record the eligible candidates of one evaluation: the first sighting starts the clock
 * (a later one never moves it) and tasks no longer eligible are forgotten.
 *
 * @param themeId - Theme / テーマID
 * @param candidates - The eligible candidates / 候補
 */
export function noteCandidatesSeen(
  themeId: number,
  candidates: Array<{ id: number; priority: string }>,
): void {
  const prefix = `${themeId}:`;
  const live = new Map(candidates.map((c) => [`${prefix}${c.id}`, priorityRank(c.priority)]));
  for (const key of firstSeen.keys()) {
    if (key.startsWith(prefix) && !live.has(key)) firstSeen.delete(key);
  }
  for (const [key, rank] of live) {
    // The clock starts once, but the rank follows the task: a demoted task must stop aging as high.
    const prev = firstSeen.get(key);
    firstSeen.set(key, { at: prev?.at ?? clock(), rank, notified: prev?.notified });
  }
}

/** A candidate in the waiting list of a theme. */
export interface WaitingCandidate {
  taskId: number;
  waitedMs: number;
  aged: boolean;
}

/**
 * Urgent/high candidates of the theme with how long they have waited.
 *
 * @param themeId - Theme / テーマID
 * @returns Waiting urgent/high candidates / 待機中の高優先度候補
 */
export function listWaiting(themeId: number): WaitingCandidate[] {
  const threshold = agingThresholdMs();
  const prefix = `${themeId}:`;
  const out: WaitingCandidate[] = [];
  for (const [key, w] of firstSeen) {
    if (!key.startsWith(prefix) || w.rank > 1) continue;
    const waitedMs = Math.max(0, clock() - w.at);
    out.push({ taskId: Number(key.slice(prefix.length)), waitedMs, aged: waitedMs >= threshold });
  }
  return out;
}

/**
 * Stable partition: aged urgent/high candidates first, the rest keep their order.
 *
 * @param themeId - Theme / テーマID
 * @param sorted - Candidates already in selection order / 選定順の候補
 * @returns Reordered candidates and the aged ids / 並べ替え後の候補と昇格したID
 */
export function promoteAged<T extends { id: number; priority: string }>(
  themeId: number,
  sorted: T[],
): { ordered: T[]; agedIds: number[] } {
  const agedIds = listWaiting(themeId)
    .filter((w) => w.aged)
    .map((w) => w.taskId);
  if (agedIds.length === 0) return { ordered: sorted, agedIds };
  const set = new Set(agedIds);
  return {
    ordered: [...sorted.filter((t) => set.has(t.id)), ...sorted.filter((t) => !set.has(t.id))],
    agedIds,
  };
}

/**
 * Forget the wait of a task that was chosen (its next wait starts from zero).
 *
 * @param themeId - Theme / テーマID
 * @param taskId - Chosen task / 選ばれたタスク
 */
export function clearWait(themeId: number, taskId: number): void {
  firstSeen.delete(`${themeId}:${taskId}`);
}

const HEAD_SKIP_LOG_INTERVAL_MS = 300_000;
const lastHeadSkip = new Map<string, number>();

/** Emit sink; tests replace it because logCycleEvent writes nothing under test. */
export type AgingEmit = (fields: Record<string, unknown>) => void;
const defaultEmit: AgingEmit = (fields) => logCycleEvent('task.deferred', fields);
let emit: AgingEmit = defaultEmit;

/**
 * Test-only: replace the cycle-log sink; no argument restores it.
 *
 * @param sink - Replacement sink / 差し替える出力先
 */
export function setAgingEmit(sink?: AgingEmit): void {
  emit = sink ?? defaultEmit;
}

/**
 * Record, per aged candidate that was not chosen, why it did not start.
 *
 * @param themeId - Theme / テーマID
 * @param agedIds - Aged candidates evaluated first / 昇格した候補
 * @param chosen - Task chosen, or null / 選ばれたタスク
 * @param rejected - Filter refusals of this evaluation / 拒否の一覧
 */
export function recordAgedOutcome(
  themeId: number,
  agedIds: number[],
  chosen: number | null,
  rejected: Array<{ taskId: number; reason: string; detail: string }> = [],
): void {
  for (const taskId of agedIds) {
    if (taskId === chosen) continue;
    // Throttled like head_not_evaluated: companion selection reaches this every tick.
    const key = `${themeId}:${taskId}:aged`;
    const last = lastHeadSkip.get(key);
    if (last !== undefined && clock() - last < HEAD_SKIP_LOG_INTERVAL_MS) continue;
    lastHeadSkip.set(key, clock());
    const refusal = rejected.find((r) => r.taskId === taskId);
    emit({
      theme: themeId,
      task: taskId,
      cause: 'aged_not_started',
      reason: refusal?.reason ?? 'not_chosen',
      detail: refusal?.detail,
      chosen: chosen ?? undefined,
      msg: 'aged high-priority task evaluated first but did not start',
    });
  }
}

/**
 * Record why no head was evaluated although candidates were waiting.
 *
 * @param themeId - Theme / テーマID
 * @param reason - `delegated_companion` | `per_theme_limit` | `resource_gate` / 評価しない理由
 * @param waiting - Waiting urgent/high candidates / 待機中の候補
 */
export function recordHeadSkipped(
  themeId: number,
  reason: string,
  waiting: WaitingCandidate[],
): void {
  // Nothing waiting = nothing to explain. Throttled because the tick (12 s) reaches this on
  // every pass while a head runs; one line per reason per interval keeps the log readable.
  if (waiting.length === 0) return;
  const key = `${themeId}:${reason}`;
  const last = lastHeadSkip.get(key);
  if (last !== undefined && clock() - last < HEAD_SKIP_LOG_INTERVAL_MS) return;
  lastHeadSkip.set(key, clock());
  emit({
    theme: themeId,
    cause: 'head_not_evaluated',
    reason,
    waiting: waiting.map((w) => ({ task: w.taskId, waitedMs: w.waitedMs, aged: w.aged })),
    msg: 'head selection skipped',
  });
}

const OBSERVE_INTERVAL_MS = 60_000;
const lastObserve = new Map<number, number>();
const log = createLogger('auto-run-wait-aging');

/**
 * True once for each urgent/high candidate that has just crossed the threshold, so the
 * selection reuse cache can judge again instead of returning a refusal stored before the
 * task became aged (the fingerprint does not read the clock).
 *
 * @param themeId - Theme / テーマID
 * @param consumer - Cache entry owner (the selection role) / キャッシュの持ち主（選定の役割）
 * @returns Whether a candidate newly crossed the threshold / 新たに閾値を越えた候補があるか
 */
export function consumeNewlyAged(themeId: number, consumer: string): boolean {
  const prefix = `${themeId}:`;
  let fired = false;
  for (const w of listWaiting(themeId)) {
    const entry = firstSeen.get(`${prefix}${w.taskId}`);
    if (w.aged && entry && !entry.notified?.has(consumer)) {
      // One mark per consumer: head and companion keep separate cache entries, and each must
      // judge again once.
      (entry.notified ??= new Set()).add(consumer);
      fired = true;
    }
  }
  return fired;
}

/**
 * Head selection was skipped before any candidate was read: read the candidates once a
 * minute, start the wait clocks and record why no head was evaluated. Never throws — a
 * failed read is logged and the caller's branch is unchanged.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param reason - Why no head was evaluated / 評価しない理由
 * @param skipTaskIds - Tasks already running (never candidates) / 実行中のタスク
 */
export async function observeHeadSkipped(
  prisma: PrismaClient,
  themeId: number,
  reason: string,
  skipTaskIds: number[],
): Promise<void> {
  try {
    const last = lastObserve.get(themeId);
    if (last === undefined || clock() - last >= OBSERVE_INTERVAL_MS) {
      lastObserve.set(themeId, clock());
      const rows = await fetchSelectionCandidates(prisma, themeId, skipTaskIds);
      noteCandidatesSeen(
        themeId,
        rows.filter((r) => r.status !== 'blocked'),
      );
    }
    recordHeadSkipped(themeId, reason, listWaiting(themeId));
  } catch (err) {
    log.warn({ err, themeId, reason }, 'head-skip observation failed');
  }
}
