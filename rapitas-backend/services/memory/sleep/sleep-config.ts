/**
 * sleep-config
 *
 * Shared limits, eligibility lists and the narrow DB shape of the nightly
 * knowledge sleep (services/memory/sleep/). Not responsible for running any stage.
 */

/**
 * Source types the sleep may re-weigh, merge or mark. Hypotheses, concerns,
 * ideas, playbooks, supervisor lessons and miss signatures use `confidence`
 * and `forgettingStage` with their own meaning, so they are never touched.
 */
export const SLEEP_SOURCE_TYPES: readonly string[] = [
  'agent_execution',
  'user_learning',
  'task_pattern',
  'distilled_procedure',
  'consolidated',
  'failure_lesson',
];

/** `validationMethod` prefix of an entry folded into a merged entry. */
export const MERGED_INTO_PREFIX = 'merged_into:';

/** `sourceId` prefix of an entry created by the nightly merge. */
export const SLEEP_MERGE_SOURCE_PREFIX = 'sleep_merge:';

/** Highest decayScore a dormant-capped entry may keep (active starts at 0.5). */
export const DORMANT_DECAY_CAP = 0.49;

/**
 * Read a positive integer env var. Only plain digit strings count: parseInt
 * would accept `5e2` or `10abc` as a valid limit.
 *
 * @param name - Env var name. / 環境変数名
 * @param fallback - Default value. / 既定値
 * @returns Parsed value or the default. / 値または既定値
 */
export function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const v = Number(raw);
  return Number.isSafeInteger(v) && v > 0 ? v : fallback;
}

/**
 * Read a similarity threshold in (0, 1] from env.
 *
 * @param name - Env var name. / 環境変数名
 * @param fallback - Default value. / 既定値
 * @returns Parsed value or the default. / 値または既定値
 */
export function envUnitFloat(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^(?:0?\.\d+|1(?:\.0+)?)$/.test(raw)) return fallback;
  const v = Number(raw);
  return v > 0 && v <= 1 ? v : fallback;
}

/** Limits of one night, read when the run starts. */
export interface SleepLimits {
  reconMaxMs: number;
  reconMaxUnits: number;
  reconWindowDays: number;
  staleMaxMs: number;
  staleMaxEntries: number;
  mergeMaxMs: number;
  mergeMaxClusters: number;
  mergeMinSim: number;
}

/**
 * Resolve the night's limits from env (see .env.example).
 *
 * @returns Limits with defaults applied. / 既定値を補った上限
 */
export function readSleepLimits(): SleepLimits {
  return {
    reconMaxMs: envPositiveInt('RAPITAS_KB_SLEEP_RECON_MAX_MS', 30_000),
    reconMaxUnits: envPositiveInt('RAPITAS_KB_SLEEP_RECON_MAX_UNITS', 500),
    reconWindowDays: envPositiveInt('RAPITAS_KB_SLEEP_RECON_WINDOW_DAYS', 14),
    staleMaxMs: envPositiveInt('RAPITAS_KB_SLEEP_STALE_MAX_MS', 30_000),
    staleMaxEntries: envPositiveInt('RAPITAS_KB_SLEEP_STALE_MAX_ENTRIES', 300),
    mergeMaxMs: envPositiveInt('RAPITAS_KB_SLEEP_MERGE_MAX_MS', 90_000),
    mergeMaxClusters: envPositiveInt('RAPITAS_KB_SLEEP_MERGE_MAX_CLUSTERS', 10),
    mergeMinSim: envUnitFloat('RAPITAS_KB_SLEEP_MERGE_MIN_SIM', 0.92),
  };
}

/** Let the event loop serve requests between batches of DB work. */
export function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
