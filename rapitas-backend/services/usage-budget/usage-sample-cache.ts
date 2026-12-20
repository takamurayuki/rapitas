/**
 * usage-sample-cache
 *
 * Keeps the execution samples the usage budget reads for a few minutes, so the
 * once-a-minute evaluation does not scan the executions table every time. Not
 * responsible for loading the samples or for the budget arithmetic.
 *
 * Why: the load filters AgentExecution by createdAt, which has no index and sits
 * after the large `command` and `output` columns, so SQLite walks every row's
 * overflow pages. Measured 2026-12-20: 0.95 s per call on 7,394 rows, called by
 * every open tab each minute — 2,093 slow evaluations in three days.
 */
import type { ClassificationRule, ExecutionUsageSample } from './usage-budget-types';

/**
 * How long loaded samples are reused.
 *
 * NOTE: The budget is a monthly, advisory figure (it never blocks an execution),
 * so a reading up to five minutes old changes no decision.
 */
export const USAGE_SAMPLE_TTL_MS = 5 * 60_000;

/** Entries kept; one per (start, rules). The start moves once a day. */
const MAX_ENTRIES = 8;

type Loaded = { samples: ExecutionUsageSample[]; unresolvedCount: number };
type SampleLoader = (since: Date, rules: ClassificationRule[], now: Date) => Promise<Loaded>;

interface Entry {
  loadedAt: number;
  value: Promise<Loaded>;
}

/**
 * Wrap a sample loader so calls for the same start and rules share one load per window.
 *
 * @param load - The real loader / 実際の読み込み
 * @param ttlMs - Reuse window / 使い回す時間
 * @returns A loader with the same signature / 同じ形の読み込み
 */
export function cacheSampleLoader(
  load: SampleLoader,
  ttlMs: number = USAGE_SAMPLE_TTL_MS,
): SampleLoader {
  const entries = new Map<string, Entry>();
  return (since, rules, now) => {
    const key = `${since.getTime()}|${JSON.stringify(rules)}`;
    const hit = entries.get(key);
    if (hit && now.getTime() - hit.loadedAt < ttlMs) return hit.value;
    const entry: Entry = { loadedAt: now.getTime(), value: load(since, rules, now) };
    // A failed load is dropped, so the next call tries again instead of repeating the error.
    entry.value.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
    });
    // Re-inserted so the map's order is oldest-first for the eviction below.
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
    return entry.value;
  };
}
