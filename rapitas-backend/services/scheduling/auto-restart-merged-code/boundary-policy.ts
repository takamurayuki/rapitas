/**
 * AutoRestartBoundaryPolicy
 *
 * Pure policy layer for task-boundary self-restart governance: classifies a
 * pending merge as immediate (touches the loop machinery itself) vs boundary
 * (batched until the next task boundary), and decides wait / defer / restart
 * from a full quiescence snapshot. Not responsible for any I/O — collection
 * of inputs and execution of the restart live in index.ts.
 */

/** How urgently a pending merge must be activated. */
export type MergeUrgency = 'immediate' | 'boundary';

/** Outcome of one boundary-restart evaluation. */
export type BoundaryRestartAction = 'wait' | 'defer' | 'restart';

/** Inputs for one boundary-restart gate evaluation. */
export interface BoundaryRestartInput {
  /** Commits on origin/<branch> ahead of the commit this process booted on. */
  aheadCount: number;
  /** Whether a shutdown is already in progress (another restart path won). */
  isShuttingDown: boolean;
  /** Live in-process agent executions (orchestrator count). */
  activeExecutions: number;
  /** DB rows claiming running/pending executions. */
  runningExecutions: number;
  /** Queued auto-run workflow items. */
  queueDepth: number;
  /** Tracked auxiliary AI CLI child processes still alive (concern #1284). */
  auxChildren: number;
  /** Whether the auto-merge watcher is mid-tick (merge processing). */
  isMerging: boolean;
  /** ms since the last merged-code restart, or null when none has ever fired. */
  msSinceLastRestart: number | null;
  /** Minimum ms required between boundary restarts. */
  minRestartIntervalMs: number;
  /** ms since the last UI-originated API request, or null when never recorded. */
  msSinceLastUiActivity: number | null;
  /** Window within which the user counts as actively using the UI. */
  uiQuietMs: number;
  /** Consecutive UI-activity deferrals accumulated so far. */
  deferCount: number;
  /** Deferral ceiling; reaching it forces the restart despite UI activity. */
  maxDeferrals: number;
}

/** Result of one boundary-restart gate evaluation. */
export interface BoundaryRestartDecision {
  /** wait = system busy (retry next boundary), defer = UI active, restart = go. */
  action: BoundaryRestartAction;
  /** The first gate that failed, or 'ok' when all passed. */
  reason: string;
  /** Defer count to persist: unchanged on wait, +1 on defer, 0 on restart. */
  nextDeferCount: number;
}

// Loop-machinery path fragments (matched as substrings after normalization).
// A merge touching any of these may itself fix the boundary/restart loop, so
// waiting for a boundary that might never come is unsafe — restart immediately.
// services/agents/ is deliberately NOT listed: including it would reclassify
// most merges as immediate and reintroduce the per-merge restart churn this
// policy exists to remove.
const LOOP_MACHINERY_FRAGMENTS = [
  'services/workflow/',
  'services/scheduling/',
  'auto-run/',
  'auto-merge',
  'shutdown-sequence',
  'scripts/restart',
  'scripts/dev-stack/',
  'restart-loop-smoke',
] as const;

/** Normalize a repo path for matching: lowercase, `\`→`/`, strip leading `./`. */
function normalizePath(path: string): string {
  let normalized = path.trim().toLowerCase().replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/**
 * Classify a pending merge by its changed file paths: immediate when any path
 * touches the loop machinery, boundary otherwise.
 *
 * Empty / unknown change sets classify as boundary — when we cannot tell what
 * a merge contains, waiting for the next boundary is the safe side (an
 * unnecessary immediate restart is the failure mode this task removes).
 *
 * @param changedPaths - Changed file paths of the pending merge, or null/undefined when unknown / 変更ファイルパス（不明時はnull）
 * @returns 'immediate' when loop machinery is touched, else 'boundary' / 機構変更ならimmediate、それ以外はboundary
 */
export function classifyMergeUrgency(
  changedPaths: readonly string[] | null | undefined,
): MergeUrgency {
  if (!changedPaths || changedPaths.length === 0) return 'boundary';
  for (const raw of changedPaths) {
    const path = normalizePath(raw);
    if (!path) continue;
    // dev.js is matched as a basename (not a bare substring) so unrelated
    // files that merely end in "dev.js" (e.g. somedev.js) never classify.
    if (path === 'dev.js' || path.endsWith('/dev.js')) return 'immediate';
    if (LOOP_MACHINERY_FRAGMENTS.some((fragment) => path.includes(fragment))) return 'immediate';
  }
  return 'boundary';
}

/**
 * Evaluate all boundary-restart quiescence gates in order and report the
 * first failure. Order: unactivated commits → shutdown in progress → active
 * executions → running executions → queue depth → aux CLI children →
 * auto-merge in progress → rate limit → UI activity (defer) → restart.
 *
 * System-busy waits (conditions a–d) keep the defer count unchanged — they
 * are transient states, not user protection. Only a UI-activity deferral
 * increments the count; hitting the ceiling forces the restart so an idle
 * open UI can never block activation forever.
 *
 * @param input - Snapshot of all gate inputs / 全ゲート入力のスナップショット
 * @returns Decision with action, first failing gate, and next defer count / 判定・失敗ゲート・次回先送りカウント
 */
export function decideBoundaryRestart(input: BoundaryRestartInput): BoundaryRestartDecision {
  const wait = (reason: string): BoundaryRestartDecision => ({
    action: 'wait',
    reason,
    nextDeferCount: input.deferCount,
  });
  if (input.aheadCount <= 0) return wait('no-unactivated-commits');
  if (input.isShuttingDown) return wait('already-shutting-down');
  if (input.activeExecutions > 0) return wait('active-executions');
  if (input.runningExecutions > 0) return wait('running-executions');
  if (input.queueDepth > 0) return wait('queue-not-empty');
  if (input.auxChildren > 0) return wait('aux-cli-children-alive');
  if (input.isMerging) return wait('auto-merge-in-progress');
  if (input.msSinceLastRestart !== null && input.msSinceLastRestart < input.minRestartIntervalMs) {
    return wait('rate-limited');
  }
  // null = no UI request ever recorded → quiet (fail-open: the frontend does
  // not send the header yet; the restart must still proceed normally).
  const uiActive =
    input.msSinceLastUiActivity !== null && input.msSinceLastUiActivity < input.uiQuietMs;
  if (uiActive) {
    if (input.deferCount < input.maxDeferrals) {
      return {
        action: 'defer',
        reason: 'ui-active-deferred',
        nextDeferCount: input.deferCount + 1,
      };
    }
    return { action: 'restart', reason: 'ui-active-forced', nextDeferCount: 0 };
  }
  return { action: 'restart', reason: 'ok', nextDeferCount: 0 };
}

/**
 * How long merged code may sit unactivated before auto-run stops starting new
 * work so the system can reach a quiet moment. 30 min — about one agent phase:
 * long enough that ordinary task boundaries (the usual activation point) get
 * their chance first, short enough that two themes alternating forever cannot
 * leave merges queued for hours (2026-11-26: five merges over 2h20m).
 */
export const RESTART_WAIT_AFTER_MS = 30 * 60 * 1000;

/**
 * Hard ceiling on one restart wait. 6 h — a backstop so a wait that can never
 * resolve (restart refused by a dirty tree, say) cannot stop dispatch forever.
 */
export const RESTART_WAIT_MAX_MS = 6 * 60 * 60 * 1000;

/** How often a restart wait re-checks whether the running work has drained. */
export const RESTART_WAIT_POLL_MS = 30 * 1000;

// Trailing slash on purpose: `prisma/schema.prisma` must not match. Matched after a
// leading "/" because git reports repo-root paths (`rapitas-backend/prisma/schema/...`).
const SCHEMA_PATH_FRAGMENTS = ['/prisma/schema/', '/prisma/schema.desktop/'] as const;

/**
 * Whether any changed path is a Prisma schema file (postgres or desktop layout).
 *
 * @param changedPaths - Changed file paths of the pending merge / 取り込み待ちの変更パス
 * @returns True when a schema directory is touched / スキーマ変更を含むか
 */
export function touchesPrismaSchema(changedPaths: readonly string[] | null | undefined): boolean {
  if (!changedPaths) return false;
  return changedPaths.some((raw) => {
    const path = `/${normalizePath(raw)}`;
    return SCHEMA_PATH_FRAGMENTS.some((fragment) => path.includes(fragment));
  });
}

/** Inputs for deciding whether to enter a restart wait. */
export interface RestartWaitStartInput {
  /** Commits on origin/<branch> not yet running in this process. */
  aheadCount: number;
  /** Epoch ms when aheadCount first became >= 1, or null when not yet observed. */
  aheadSinceAt: number | null;
  now: number;
  /** ms since the last automatic restart, or null when none ever fired. */
  msSinceLastRestart: number | null;
  /** Floor between automatic restarts (same value the restart gate uses). */
  minRestartIntervalMs: number;
  /** Changed paths of the pending merge. */
  changedPaths: readonly string[];
}

/** Outcome of the restart-wait start decision. */
export interface RestartWaitStartDecision {
  start: boolean;
  reason: 'nothing-ahead' | 'rate-limited' | 'schema-change' | 'ahead-too-long' | 'not-yet';
}

/**
 * Decide whether auto-run should stop starting new work to let a restart through.
 *
 * The 60 min restart floor is part of the entry condition: entering a wait the
 * rate limit would then refuse to end would stop dispatch for nothing.
 *
 * @param input - Wait inputs / 判定入力
 * @returns Whether to start waiting, with the reason / 開始可否と理由
 */
export function decideRestartWaitStart(input: RestartWaitStartInput): RestartWaitStartDecision {
  if (input.aheadCount <= 0) return { start: false, reason: 'nothing-ahead' };
  if (input.msSinceLastRestart !== null && input.msSinceLastRestart < input.minRestartIntervalMs) {
    return { start: false, reason: 'rate-limited' };
  }
  // A schema/client skew is worse the longer it lasts, so it skips the 30 min.
  if (touchesPrismaSchema(input.changedPaths)) return { start: true, reason: 'schema-change' };
  if (input.aheadSinceAt !== null && input.now - input.aheadSinceAt >= RESTART_WAIT_AFTER_MS) {
    return { start: true, reason: 'ahead-too-long' };
  }
  return { start: false, reason: 'not-yet' };
}

/**
 * Queue depth the restart gates should read: only items that can actually run.
 *
 * Falls back to the raw depth for snapshots that predate the field.
 *
 * @param snapshot - Agent system snapshot / システムスナップショット
 * @returns Depth to compare against 0 / 再起動判定に使う件数
 */
export function restartQueueDepth(snapshot: {
  queueDepth: number;
  dispatchableQueueDepth?: number;
}): number {
  return snapshot.dispatchableQueueDepth ?? snapshot.queueDepth;
}

/**
 * Whether the system is too busy (or unreadable) to restart right now.
 *
 * @param snapshot - Agent system snapshot / システムスナップショット
 * @returns True when a restart must not fire / 再起動してはいけない状態か
 */
export function isSnapshotBusy(snapshot: {
  activeExecutionsDegraded: boolean;
  isShuttingDown: boolean;
  activeExecutions: number;
  runningExecutions: number;
  queueDepth: number;
  dispatchableQueueDepth?: number;
}): boolean {
  return (
    snapshot.activeExecutionsDegraded ||
    snapshot.isShuttingDown ||
    snapshot.activeExecutions > 0 ||
    snapshot.runningExecutions > 0 ||
    restartQueueDepth(snapshot) > 0
  );
}

/** Parse a positive-integer env var, falling back on absent/invalid values. */
function resolvePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Default floor between two automatic restarts, shared by all three paths
 * (dev-restart-on-dry, boundary restart, poller). 60 min — each restart stops
 * the backend for 36-63 s, and 2026-11-25 saw ten of them in one day; merges
 * that land inside the window are picked up together by the next restart.
 * POST /deploy/now is never held by this floor.
 */
export const DEFAULT_AUTO_RESTART_MIN_INTERVAL_MS = 60 * 60 * 1000;
// 3 min — how recently a UI request must have arrived to count as "in use".
const DEFAULT_UI_QUIET_MS = 3 * 60 * 1000;
// 5 — deferral ceiling before the restart fires despite UI activity.
const DEFAULT_MAX_DEFERRALS = 5;
// 15 min — a modest fetch cadence; the fetch is a small network call but the
// poller runs forever, so keep it slower than the 5s-class pollers.
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
// 2 polls — roughly half an hour at the default cadence.
const DEFAULT_IDLE_BOUNDARY_POLLS = 2;

/**
 * How often the poller looks for merged code.
 *
 * @returns Interval in ms (RAPITAS_AUTO_RESTART_MERGED_CODE_INTERVAL_MS, default 15 min) / チェック間隔
 */
export function resolveIntervalMs(): number {
  return resolvePositiveIntEnv('RAPITAS_AUTO_RESTART_MERGED_CODE_INTERVAL_MS', DEFAULT_INTERVAL_MS);
}

/**
 * How many consecutive idle polls make a batched merge activate anyway.
 *
 * Lives here with the other restart-timing knobs rather than in the scheduler:
 * it is a policy number, and that file is at the per-file size limit.
 *
 * @returns Poll count (RAPITAS_RESTART_IDLE_BOUNDARY_POLLS, default 2) / 必要な連続アイドル回数
 */
export function resolveIdleBoundaryPolls(): number {
  return resolvePositiveIntEnv('RAPITAS_RESTART_IDLE_BOUNDARY_POLLS', DEFAULT_IDLE_BOUNDARY_POLLS);
}

/**
 * Resolve the minimum interval between boundary restarts.
 *
 * @returns Interval in ms (RAPITAS_RESTART_MIN_INTERVAL_MS, default 60 min) / 最低再起動間隔（ミリ秒）
 */
export function resolveRestartMinIntervalMs(): number {
  return resolvePositiveIntEnv(
    'RAPITAS_RESTART_MIN_INTERVAL_MS',
    DEFAULT_AUTO_RESTART_MIN_INTERVAL_MS,
  );
}

/**
 * Resolve the minimum interval between poller (machinery-merge) restarts.
 *
 * @returns Interval in ms (RAPITAS_AUTO_RESTART_MERGED_CODE_MIN_INTERVAL_MS, default 60 min) / 最低再起動間隔（ミリ秒）
 */
export function resolvePollerMinRestartIntervalMs(): number {
  return resolvePositiveIntEnv(
    'RAPITAS_AUTO_RESTART_MERGED_CODE_MIN_INTERVAL_MS',
    DEFAULT_AUTO_RESTART_MIN_INTERVAL_MS,
  );
}

/**
 * Resolve the minimum interval between dev-restart-on-dry restarts.
 *
 * @returns Interval in ms (RAPITAS_DEV_RESTART_MIN_INTERVAL_MS, default 60 min) / 最低再起動間隔（ミリ秒）
 */
export function resolveDevRestartMinIntervalMs(): number {
  return resolvePositiveIntEnv(
    'RAPITAS_DEV_RESTART_MIN_INTERVAL_MS',
    DEFAULT_AUTO_RESTART_MIN_INTERVAL_MS,
  );
}

/**
 * Resolve the UI-quiet window for the boundary restart.
 *
 * @returns Window in ms (RAPITAS_RESTART_UI_QUIET_MS, default 3 min) / UI静穏窓（ミリ秒）
 */
export function resolveRestartUiQuietMs(): number {
  return resolvePositiveIntEnv('RAPITAS_RESTART_UI_QUIET_MS', DEFAULT_UI_QUIET_MS);
}

/**
 * Resolve the UI-activity deferral ceiling. Unlike the interval envs, 0 is a
 * valid value (= never defer, restart as soon as the system is quiescent).
 *
 * @returns Deferral ceiling (RAPITAS_RESTART_MAX_DEFERRALS, default 5) / 先送り上限回数
 */
export function resolveRestartMaxDeferrals(): number {
  const raw = process.env.RAPITAS_RESTART_MAX_DEFERRALS;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_DEFERRALS;
}
