/**
 * tick-stage-timer
 *
 * Per-stage wall time of one theme advance (task 1673): a collector lives in
 * AsyncLocalStorage for the duration of the advance and {@link timeStage}
 * adds to it. Also derives each stage's self time and the time no stage covered
 * (task 1681). Outside a collector timeStage only runs the function, so the
 * completion paths that call selection on their own are unaffected and never
 * mixed into a tick's numbers. Not responsible for deciding anything.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** Stage names of one advance; a `stages` time includes its inner stages. */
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
  /** Time of each stage with its inner stages subtracted. */
  selfMs: Partial<Record<TickStageName, number>>;
  /** Time during which no stage was running. */
  outsideMs: number;
}

/** One ranked stage of {@link summarizeStages}. */
export interface RankedStage {
  stage: TickStageName;
  selfMs: number;
  count: number;
}

/** Log fields of a report: the self times plus `outsideStagesMs` make up the advance. */
export interface StageSummary {
  topStages: RankedStage[];
  otherStagesMs: number;
  outsideStagesMs: number;
}

type Collector = Partial<Record<TickStageName, StageTotal>>;

/** One finished stage call. */
interface Interval {
  id: number;
  parentId: number | null;
  name: TickStageName;
  start: number;
  end: number;
}

interface Measure {
  collector: Collector;
  intervals: Interval[];
  nextId: number;
}

interface Context {
  measure: Measure;
  /** Id of the stage call this code runs inside, if any. */
  parentId: number | null;
}

const storage = new AsyncLocalStorage<Context>();
const listeners = new Set<(report: TickStageReport) => void>();

/** Open a stage call: the context its work runs in, and the closer. */
function openStage({ measure, parentId }: Context, name: TickStageName) {
  const id = measure.nextId++;
  const start = performance.now();
  return {
    context: { measure, parentId: id },
    close(): void {
      const end = performance.now();
      const cur = measure.collector[name] ?? { ms: 0, count: 0 };
      cur.ms += end - start;
      cur.count += 1;
      measure.collector[name] = cur;
      measure.intervals.push({ id, parentId, name, start, end });
    },
  };
}

/**
 * Sweep the advance's timeline: each slice goes to the running stage calls that
 * have no running child (split evenly when several overlap), or to `outsideMs`.
 * So the self times plus `outsideMs` always equal the total.
 */
function attribute(intervals: Interval[], from: number, to: number) {
  const events = intervals
    .filter((i) => i.end > i.start)
    .flatMap((i) => [
      { at: i.start, opens: true, interval: i },
      { at: i.end, opens: false, interval: i },
    ])
    .sort((a, b) => a.at - b.at);
  const running = new Map<number, TickStageName>();
  const runningChildren = new Map<number, number>();
  const leaves = new Map<number, TickStageName>();
  const selfMs: Partial<Record<TickStageName, number>> = {};
  let outsideMs = 0;
  let at = from;
  const advanceTo = (next: number): void => {
    const length = next - at;
    if (length <= 0) return;
    if (leaves.size === 0) outsideMs += length;
    for (const name of leaves.values()) {
      selfMs[name] = (selfMs[name] ?? 0) + length / leaves.size;
    }
    at = next;
  };
  for (const { at: when, opens, interval } of events) {
    advanceTo(when);
    const { id, parentId, name } = interval;
    if (opens) {
      running.set(id, name);
      if (!runningChildren.get(id)) leaves.set(id, name);
    } else {
      running.delete(id);
      leaves.delete(id);
    }
    if (parentId === null) continue;
    const children = (runningChildren.get(parentId) ?? 0) + (opens ? 1 : -1);
    runningChildren.set(parentId, children);
    const parentName = running.get(parentId);
    if (children > 0) leaves.delete(parentId);
    else if (parentName) leaves.set(parentId, parentName);
  }
  advanceTo(to);
  return { selfMs, outsideMs };
}

/**
 * Time an async stage of the current advance (no-op outside one).
 *
 * @param name - Stage / 段階名
 * @param fn - The work / 計測する処理
 * @returns fn's result / fn の結果
 */
export async function timeStage<T>(name: TickStageName, fn: () => Promise<T>): Promise<T> {
  const context = storage.getStore();
  if (!context) return fn();
  const stage = openStage(context, name);
  try {
    return await storage.run(stage.context, fn);
  } finally {
    stage.close();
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
  const context = storage.getStore();
  if (!context) return fn();
  const stage = openStage(context, name);
  try {
    return storage.run(stage.context, fn);
  } finally {
    stage.close();
  }
}

/**
 * Run one theme advance with a fresh collector, then hand the report to
 * `onReport` and the listeners.
 *
 * @param themeId - Theme being advanced / テーマID
 * @param fn - The advance / 見回り1回
 * @param onReport - Receives the report even when `fn` throws / 例外時も呼ばれる受け手
 * @returns The report / 計測結果
 */
export async function measureTickStages(
  themeId: number,
  fn: () => Promise<void>,
  onReport?: (report: TickStageReport) => void,
): Promise<TickStageReport> {
  const measure: Measure = { collector: {}, intervals: [], nextId: 0 };
  const t0 = performance.now();
  let report: TickStageReport | null = null;
  try {
    await storage.run({ measure, parentId: null }, fn);
  } finally {
    // Reported even when the advance throws, so a failing tick is still visible.
    const t1 = performance.now();
    report = {
      themeId,
      totalMs: t1 - t0,
      stages: measure.collector,
      ...attribute(measure.intervals, t0, t1),
    };
    onReport?.(report);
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
 * Rank a report's stages by self time for the log. Overlapping stages share
 * their common time evenly, so the figures split the advance rather than give
 * each call's own latency. Values are rounded, so sums may be off by a few ms.
 *
 * @param report - Report / 計測結果
 * @param limit - Stages listed by name / 名前を出す段階の数
 * @returns Log fields / ログ用の値
 */
export function summarizeStages(report: TickStageReport, limit = 5): StageSummary {
  // flatMap keeps TICK_STAGES order, which the stable sort preserves on ties.
  const ranked = TICK_STAGES.flatMap((stage) => {
    const total = report.stages[stage];
    return total ? [{ stage, selfMs: report.selfMs[stage] ?? 0, count: total.count }] : [];
  }).sort((a, b) => b.selfMs - a.selfMs);
  return {
    topStages: ranked.slice(0, limit).map((r) => ({ ...r, selfMs: Math.round(r.selfMs) })),
    otherStagesMs: Math.round(ranked.slice(limit).reduce((sum, r) => sum + r.selfMs, 0)),
    outsideStagesMs: Math.round(report.outsideMs),
  };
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
