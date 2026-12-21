/**
 * rework-types
 *
 * Shared types and the single source of the rework window length for the
 * post-merge rework report. Holds no logic.
 */

/** Days after a merge during which a revert or fix counts as rework (the only place 14 lives). */
export const DEFAULT_REWORK_DAYS = 14;

/** Seconds in one day; commit times are epoch seconds throughout. */
export const SECONDS_PER_DAY = 86400;

/** One commit as read from `git log`. */
export interface GitCommit {
  hash: string;
  parents: string[];
  /** Committer time in epoch seconds (author time moves on rebase). */
  time: number;
  subject: string;
  body: string;
}

/** A task whose merge was judged to be rework. */
export interface ReworkTask {
  taskId: number;
  pr: number;
  mergeHash: string;
  mergeSubject: string;
  strict: boolean;
  wide: boolean;
  /** Hashes of the Revert commits that undo the task (strict evidence). */
  revertHashes: string[];
  /** Hashes of the fix commits that touched the task's product files (wide-only evidence). */
  fixHashes: string[];
}

/** A rate is null when the denominator is 0, never NaN. */
export interface ReworkCount {
  count: number;
  rate: number | null;
}

export interface ReworkReport {
  /** YYYY-MM-DD, interpreted as 00:00 UTC. */
  asOf: string;
  days: number;
  ref: string;
  denominator: number;
  strict: ReworkCount;
  wide: ReworkCount;
  /** Merges younger than `days` at the as-of date: counted, not judged. */
  observing: number;
  /** PR merges whose heading has no readable task id. */
  excluded: number;
  /** Only tasks judged as rework, in merge order. */
  tasks: ReworkTask[];
}
