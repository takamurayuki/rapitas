/**
 * check-timing
 *
 * Collects, for one verification job, how long each check took, how long it
 * waited for the heavy-check slot, and how many verification suites ran in this
 * process at the same time. Diagnostic only: it never changes a check's result,
 * order or errors, and does not persist anything.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_ENTRIES = 200;
const MAX_LABEL_CHARS = 120;

/** Whole `runAutomatedVerification` call. `durationMs` is null while running. */
export interface SuiteTiming {
  startedAt: string;
  durationMs: number | null;
  concurrencyAtStart: number;
  maxConcurrency: number;
}

/** One check. `durationMs` null means unfinished, never "zero". */
export interface CheckTiming {
  check: string;
  project?: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  /** Time its commands waited for a slot while the check held none. */
  slotWaitMs: number;
  concurrencyAtStart: number;
  maxConcurrency: number;
  threw?: true;
}

/** One command that went through the heavy-check slot. */
export interface CommandTiming {
  check: string | null;
  label: string;
  waitMs: number;
  runMs: number | null;
}

/** The persisted breakdown of one job. */
export interface CheckTimingReport {
  suite: SuiteTiming | null;
  checks: CheckTiming[];
  commands: CommandTiming[];
  truncated?: true;
}

/** Mutable collector of one job. */
export type CheckTimingLog = CheckTimingReport;

/** Slot accounting of one running check. */
interface CheckScope {
  entry: CheckTiming;
  waiting: number;
  holding: number;
  since: number;
  closed: boolean;
}

const logScope = new AsyncLocalStorage<CheckTimingLog>();
const checkScope = new AsyncLocalStorage<CheckScope>();
// Suites of every caller are counted, with or without a collector: they all
// compete for the same heavy-check slot.
let activeSuites = 0;
const watchers = new Set<{ maxConcurrency: number }>();
let clock: () => number = Date.now;

const iso = (ms: number) => new Date(ms).toISOString();

/** @returns Name of the check running in this async chain, or null. / 実行中の検査名 */
export function currentCheckName(): string | null {
  return checkScope.getStore()?.entry.check ?? null;
}

/** @returns An empty collector for one job. / 1ジョブ分の空の収集先 */
export function createCheckTimingLog(): CheckTimingLog {
  return { suite: null, checks: [], commands: [] };
}

/**
 * Runs `run` with `log` as the collector; async-local so jobs never mix.
 *
 * @param log - Collector of this job. / このジョブの収集先
 * @param run - Work to measure. / 計測する処理
 * @returns Whatever `run` returns. / run の戻り値
 */
export function withCheckTimingLog<T>(log: CheckTimingLog, run: () => T): T {
  return logScope.run(log, run);
}

/**
 * Counts a verification suite as running and times it.
 *
 * @param run - The whole suite. / 検査一式
 * @returns Whatever `run` resolves with. / run の結果
 */
export async function trackVerificationSuite<T>(run: () => Promise<T>): Promise<T> {
  const startedAt = clock();
  activeSuites++;
  for (const w of watchers) w.maxConcurrency = Math.max(w.maxConcurrency, activeSuites);
  const suite: SuiteTiming = {
    startedAt: iso(startedAt),
    durationMs: null,
    concurrencyAtStart: activeSuites,
    maxConcurrency: activeSuites,
  };
  const log = logScope.getStore();
  if (log) log.suite = suite;
  watchers.add(suite);
  try {
    return await run();
  } finally {
    suite.durationMs = clock() - startedAt;
    watchers.delete(suite);
    activeSuites--;
  }
}

/** Open a check record, or null when nothing collects (or the list is full). */
function openCheck(check: string, project: string | undefined) {
  const log = logScope.getStore();
  if (!log) return null;
  if (log.checks.length >= MAX_ENTRIES) {
    log.truncated = true;
    return null;
  }
  const startedAt = clock();
  const entry: CheckTiming = {
    check,
    ...(project === undefined ? {} : { project }),
    startedAt: iso(startedAt),
    finishedAt: null,
    durationMs: null,
    slotWaitMs: 0,
    concurrencyAtStart: activeSuites,
    maxConcurrency: activeSuites,
  };
  log.checks.push(entry);
  watchers.add(entry);
  const scope: CheckScope = { entry, waiting: 0, holding: 0, since: startedAt, closed: false };
  const close = () => {
    const end = clock();
    settleWait(scope, end);
    scope.closed = true;
    entry.finishedAt = iso(end);
    entry.durationMs = end - startedAt;
    watchers.delete(entry);
  };
  return { scope, entry, close };
}

/** Add the elapsed span to the wait total if the check was only waiting. */
function settleWait(scope: CheckScope, at: number): void {
  if (scope.closed) return;
  if (scope.waiting > 0 && scope.holding === 0) scope.entry.slotWaitMs += at - scope.since;
  scope.since = at;
}

/**
 * Times an async check. The value and any error pass through unchanged.
 *
 * @param check - Check name. / 検査名
 * @param run - The check. / 検査本体
 * @param opts.project - Project root the run covers. / 対象プロジェクト
 * @returns Whatever `run` resolves with. / run の結果
 */
export async function timeCheck<T>(
  check: string,
  run: () => Promise<T>,
  opts: { project?: string } = {},
): Promise<T> {
  const open = openCheck(check, opts.project);
  if (!open) return run();
  try {
    return await checkScope.run(open.scope, run);
  } catch (err) {
    open.entry.threw = true;
    throw err;
  } finally {
    open.close();
  }
}

/**
 * Synchronous counterpart of {@link timeCheck}.
 *
 * @param check - Check name. / 検査名
 * @param run - The check. / 検査本体
 * @param opts.project - Project root the run covers. / 対象プロジェクト
 * @returns Whatever `run` returns. / run の戻り値
 */
export function timeCheckSync<T>(check: string, run: () => T, opts: { project?: string } = {}): T {
  const open = openCheck(check, opts.project);
  if (!open) return run();
  try {
    return run();
  } catch (err) {
    open.entry.threw = true;
    throw err;
  } finally {
    open.close();
  }
}

/**
 * Starts measuring one slot request. The caller's check is captured now, so a
 * grant or release running in another async context is still attributed here.
 * Both notifications are synchronous, idempotent and never throw.
 *
 * @param label - Command label. / コマンドの表示名
 * @returns `granted` when the slot is obtained, `released` when it is freed. / 通知関数
 */
export function openSlotWait(label: string): { granted: () => void; released: () => void } {
  const log = logScope.getStore();
  if (!log) return { granted: () => {}, released: () => {} };
  const scope = checkScope.getStore();
  const requestedAt = clock();
  if (scope && !scope.closed) {
    settleWait(scope, requestedAt);
    scope.waiting++;
  }
  let grantedAt: number | null = null;
  let released = false;
  let command: CommandTiming | null = null;
  return {
    granted: () => {
      if (grantedAt !== null) return;
      grantedAt = clock();
      if (scope?.closed) return;
      if (scope) {
        settleWait(scope, grantedAt);
        scope.waiting--;
        scope.holding++;
      }
      if (log.commands.length >= MAX_ENTRIES) {
        log.truncated = true;
        return;
      }
      command = {
        check: scope?.entry.check ?? null,
        label: label.slice(0, MAX_LABEL_CHARS),
        waitMs: grantedAt - requestedAt,
        runMs: null,
      };
      log.commands.push(command);
    },
    released: () => {
      if (released || grantedAt === null) return;
      released = true;
      // A kill-grace release can arrive after the record was saved.
      if (scope?.closed) return;
      const at = clock();
      if (scope) {
        settleWait(scope, at);
        scope.holding--;
      }
      if (command) command.runMs = at - grantedAt;
    },
  };
}

/**
 * Copy of a report within the persisted size limits.
 *
 * @param report - Collector or report. / 収集先
 * @returns Detached, capped copy. / 上限を適用した複製
 */
export function snapshotCheckTiming(report: CheckTimingReport): CheckTimingReport {
  const over = report.checks.length > MAX_ENTRIES || report.commands.length > MAX_ENTRIES;
  return {
    suite: report.suite ? { ...report.suite } : null,
    checks: report.checks.slice(0, MAX_ENTRIES).map((c) => ({ ...c })),
    commands: report.commands
      .slice(0, MAX_ENTRIES)
      .map((c) => ({ ...c, label: c.label.slice(0, MAX_LABEL_CHARS) })),
    ...(report.truncated || over ? { truncated: true as const } : {}),
  };
}

/**
 * Fixes the clock. Tests only.
 *
 * @param fn - Millisecond clock, or null for the default. / 時刻関数（null で既定）
 */
export function setCheckTimingClockForTests(fn: (() => number) | null): void {
  clock = fn ?? Date.now;
}
