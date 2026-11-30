/**
 * tick-stage-timer
 *
 * Per-stage wall time of one theme advance (task 1673): a collector lives in
 * AsyncLocalStorage for the duration of the advance and {@link timeStage}
 * adds to it. Outside a collector timeStage only runs the function, so the
 * completion paths that call selection on their own are unaffected and never
 * mixed into a tick's numbers. Not responsible for deciding anything.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** Stage names of one advance; a stage's time includes its inner stages. */
export const TICK_STAGES = [
  'repair_check',
  'iteration_budget',
  'active_advance',
  'slot_resource_gate',
  'pr_ci_read',
  'candidate_fetch',
  'plan_read',
  'overlap_judge',
  'fingerprint',
] as const;

/** One stage name. */
export type TickStageName = (typeof TICK_STAGES)[number];

/** Time and call count of one stage. */
export interface StageTotal {
  ms: number;
  count: number;
}

/** What one advance measured. */
export interface TickStageReport {
  themeId: number;
  totalMs: number;
  stages: Partial<Record<TickStageName, StageTotal>>;
}

type Collector = Partial<Record<TickStageName, StageTotal>>;

const storage = new AsyncLocalStorage<Collector>();
const listeners = new Set<(report: TickStageReport) => void>();

function add(collector: Collector, name: TickStageName, ms: number): void {
  const cur = collector[name] ?? { ms: 0, count: 0 };
  cur.ms += ms;
  cur.count += 1;
  collector[name] = cur;
}

/**
 * Time an async stage of the current advance (no-op outside one).
 *
 * @param name - Stage / 段階名
 * @param fn - The work / 計測する処理
 * @returns fn's result / fn の結果
 */
export async function timeStage<T>(name: TickStageName, fn: () => Promise<T>): Promise<T> {
  const collector = storage.getStore();
  if (!collector) return fn();
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    add(collector, name, performance.now() - t0);
  }
}

/**
 * Time a synchronous stage of the current advance (no-op outside one).
 *
 * @param name - Stage / 段階名
 * @param fn - The work / 計測する処理
 * @returns fn's result / fn の結果
 */
export function timeStageSync<T>(name: TickStageName, fn: () => T): T {
  const collector = storage.getStore();
  if (!collector) return fn();
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    add(collector, name, performance.now() - t0);
  }
}

/**
 * Run one theme advance with a fresh collector, then hand the report to the
 * listeners.
 *
 * @param themeId - Theme being advanced / テーマID
 * @param fn - The advance / 見回り1回
 * @returns The report (also given to listeners) / 計測結果
 */
export async function measureTickStages(
  themeId: number,
  fn: () => Promise<void>,
): Promise<TickStageReport> {
  const collector: Collector = {};
  const t0 = performance.now();
  let report: TickStageReport | null = null;
  try {
    await storage.run(collector, fn);
  } finally {
    // Reported even when the advance throws, so a failing tick is still visible.
    report = { themeId, totalMs: performance.now() - t0, stages: collector };
    for (const l of listeners) l(report);
  }
  return report;
}

/**
 * Subscribe to every advance's stage report (tests and diagnostics).
 *
 * @param listener - Receives each report / 計測結果の受け手
 * @returns Unsubscribe / 購読の解除
 */
export function onTickStages(listener: (report: TickStageReport) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Compact one-line form of a report for logs (`stage=ms/count`).
 *
 * @param report - Report / 計測結果
 * @returns Log fields / ログ用の値
 */
export function formatStages(report: TickStageReport): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of TICK_STAGES) {
    const s = report.stages[name];
    if (s) out[name] = `${Math.round(s.ms)}ms/${s.count}`;
  }
  return out;
}

type PlanReader = (taskId: number) => Promise<string[]>;

/**
 * Wrap a scope-overlap context so its plan reads count as `plan_read`.
 *
 * @param scope - Scope context, or null/undefined / 重複の文脈
 * @returns The same context with timed plan readers / 計測付きの文脈
 */
export function withTimedPlanReads<
  T extends { getPlanFiles: PlanReader; getCiWaitPlanFiles?: PlanReader },
>(scope: T | null | undefined): T | null | undefined {
  if (!scope) return scope;
  const { getPlanFiles, getCiWaitPlanFiles } = scope;
  return {
    ...scope,
    getPlanFiles: (taskId: number) => timeStage('plan_read', () => getPlanFiles(taskId)),
    ...(getCiWaitPlanFiles
      ? {
          getCiWaitPlanFiles: (taskId: number) =>
            timeStage('plan_read', () => getCiWaitPlanFiles(taskId)),
        }
      : {}),
  };
}
