/**
 * AutoRestartBoundaryPolicy
 *
 * Pure policy layer for task-boundary self-restart governance: classifies a
 * pending merge as immediate (touches the loop machinery itself) vs boundary
 * (batched until the next task boundary), and decides wait / defer / restart
 * from a full quiescence snapshot. Not responsible for any I/O — collection
 * of inputs and execution of the restart live in index.ts.
 */

import { RESTART_WAIT_AFTER_MS } from './boundary/restart-timing-config';

// Re-exported so existing importers of the policy keep their paths.
export * from './boundary/restart-timing-config';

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
  /** ms a merge has held the restart during a restart wait (absent = none). */
  mergeHeldMs?: number;
  /** Hold after which a merge no longer blocks the restart (absent = never). */
  mergeHoldMaxMs?: number;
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
  /** A restart wait still releases dispatch for UI use; such deferrals are not counted. */
  uiHoldOpen?: boolean;
}

/** Result of one boundary-restart gate evaluation. */
export interface BoundaryRestartDecision {
  /** wait = system busy (retry next boundary), defer = UI active, restart = go. */
  action: BoundaryRestartAction;
  /** The first gate that failed, or 'ok' when all passed. */
  reason: string;
  /** Defer count to persist: unchanged on wait, +1 on defer (0 while uiHoldOpen), 0 on restart. */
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
 * The auto-merge gate gives way once `mergeHeldMs` reaches `mergeHoldMaxMs`:
 * a restart wait stops dispatch, so an endless merge hold stalls the queue.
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
  const mergeForced = input.isMerging && isMergeHoldExpired(input);
  if (input.isMerging && !mergeForced) return wait('auto-merge-in-progress');
  if (input.msSinceLastRestart !== null && input.msSinceLastRestart < input.minRestartIntervalMs) {
    return wait('rate-limited');
  }
  // null = no UI request ever recorded → quiet (fail-open: the frontend does
  // not send the header yet; the restart must still proceed normally).
  const uiActive =
    input.msSinceLastUiActivity !== null && input.msSinceLastUiActivity < input.uiQuietMs;
  if (uiActive) {
    if (input.uiHoldOpen && input.maxDeferrals > 0) {
      return { action: 'defer', reason: 'ui-active-deferred', nextDeferCount: 0 };
    }
    if (input.deferCount < input.maxDeferrals) {
      return {
        action: 'defer',
        reason: 'ui-active-deferred',
        nextDeferCount: input.deferCount + 1,
      };
    }
    return { action: 'restart', reason: 'ui-active-forced', nextDeferCount: 0 };
  }
  return { action: 'restart', reason: mergeForced ? 'merge-hold-forced' : 'ok', nextDeferCount: 0 };
}

/**
 * Whether a merge hold has reached its ceiling.
 *
 * @param hold - Held time and ceiling / 見送り経過時間と上限
 * @returns True when the merge gate must give way / 上限に達したか
 */
export function isMergeHoldExpired(hold: {
  mergeHeldMs?: number;
  mergeHoldMaxMs?: number;
}): boolean {
  return (
    hold.mergeHeldMs !== undefined &&
    hold.mergeHoldMaxMs !== undefined &&
    hold.mergeHeldMs >= hold.mergeHoldMaxMs
  );
}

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
