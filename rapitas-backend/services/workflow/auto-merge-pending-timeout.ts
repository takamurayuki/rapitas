/**
 * auto-merge-pending-timeout
 *
 * Decides what the auto-merge watcher does when a candidate's CI has been
 * pending past the timeout: report a CI timeout, or — when GitHub says the PR is
 * no longer open — sync the local row instead. It does not read checks or merge.
 */
import { createLogger } from '../../config/logger';
import { readPrState } from './auto-merge-checks';
import {
  decidePendingWait,
  readConflictFiledAt,
  readPrWaitProbe,
  type PrWaitProbe,
} from './auto-merge-pending-probe';
import { forgetHead, observeHead } from './auto-merge-head-watch';
import { settleTerminalPr } from './auto-merge/settle-closed-pr';
import { notify as defaultNotify } from './auto-merge-notify';
import type { Candidate } from './auto-merge-candidates';

const log = createLogger('workflow:auto-merge-pending-timeout');

/** How long CI may stay pending before the watcher reports a timeout. */
export const PENDING_TIMEOUT_MS = 90 * 60 * 1000;

/** Outcome of one pending-timeout decision. */
export type PendingTimeoutOutcome = 'waiting' | 'settled' | 'timed_out';

/** Injectable side effects (tests). */
export interface PendingTimeoutDeps {
  /** Clock (epoch ms). */
  now: () => number;
  /** The PR's lifecycle state on GitHub ('open' | 'closed' | 'merged'), or null when unreadable. */
  readPrState: (cwd: string, prNumber: number) => Promise<string | null>;
  /** One GitHub read of state, merge state and head commit date; null when unreadable. */
  readWaitProbe: (cwd: string, prNumber: number) => Promise<PrWaitProbe | null>;
  /** Latest conflict-filed time after `since` (epoch ms), or null. */
  readConflictFiledAt: (taskId: number, since: number) => Promise<number | null>;
  /** Settle a merged/closed PR (records first, row last); false = stays a candidate. */
  settle: (c: Candidate, state: 'merged' | 'closed') => Promise<boolean>;
  /** Record a terminal auto-merge outcome (the watcher's `mark`). */
  mark: (taskId: number, cause: string, reason: string) => Promise<void>;
  /** Send a notification. */
  notify: typeof defaultNotify;
}

/**
 * Handle a candidate whose CI is still pending: wait inside the window, and past
 * it ask GitHub whether the PR is still open before reporting a CI timeout.
 *
 * NOTE: A PR merged or closed outside this app keeps its local row 'open' until
 * pr-state-reconciler re-asks GitHub, which it does at most every 6 h. Trendline
 * task 1528's PR #26 was merged by hand and the watcher recorded "ci timeout"
 * with a timeout notification on three ticks (2026-11-22). A merged row is then
 * completed by recoverMergedTasks on the next tick; GitHub stays the authority.
 *
 * @param c - The auto-merge candidate. / 自動マージ候補
 * @param deps - Clock, GitHub read, local sync, mark and notify. / 依存
 * @param waitDetail - What the wait was for on this pass, appended to the record. / 待っていた内容
 * @returns What happened. / 判定結果
 */
export async function handlePendingTimeout(
  c: Candidate,
  deps: Partial<PendingTimeoutDeps> & Pick<PendingTimeoutDeps, 'mark'>,
  waitDetail?: string,
): Promise<PendingTimeoutOutcome> {
  const d: PendingTimeoutDeps = {
    now: Date.now,
    readPrState,
    readWaitProbe: readPrWaitProbe,
    readConflictFiledAt,
    settle: (cand, state) => settleTerminalPr(cand, state),
    notify: defaultNotify,
    ...deps,
  };
  const since = (c.waitSince ?? c.completedAt)?.getTime() ?? d.now();
  if (d.now() - since <= PENDING_TIMEOUT_MS) return 'waiting';

  // At most one GitHub read per pass past the window: the probe, or — when a caller
  // injected only readPrState (the legacy contract) — that single read. A failed
  // probe is not retried through readPrState; it times out as before.
  const legacy = deps.readPrState !== undefined && deps.readWaitProbe === undefined;
  const probe = legacy ? null : await d.readWaitProbe(c.cwd, c.prNumber);
  const ghState = legacy ? await d.readPrState(c.cwd, c.prNumber) : (probe?.state ?? null);
  if (ghState === 'merged' || ghState === 'closed') {
    // A failed settle leaves the PR a candidate; report no timeout for a PR that is not open.
    if (!(await d.settle(c, ghState))) return 'waiting';
    forgetHead(c.taskId);
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber, state: ghState },
      '[auto-merge] PR is no longer open on GitHub — synced instead of reporting a CI timeout',
    );
    return 'settled';
  }

  if (probe) {
    // Observed on every pass past the window so a push during a DIRTY wait is seen.
    const headChangedAt = observeHead(c.taskId, probe.headSha, d.now());
    const conflictFiledAt = await d.readConflictFiledAt(c.taskId, since);
    const decision = decidePendingWait({
      now: d.now(),
      since,
      mergeState: probe.mergeState,
      headCommittedAt: probe.headCommittedAt,
      headChangedAt,
      conflictFiledAt,
    });
    if (decision === 'waiting') return 'waiting';
  }

  forgetHead(c.taskId);
  const reason = waitDetail ? `ci timeout (${waitDetail})` : 'ci timeout';
  await d.mark(c.taskId, 'auto_merge_blocked', reason);
  await d.notify({
    taskId: c.taskId,
    type: 'auto_merge_timeout',
    title: '自動マージ保留（CIタイムアウト）',
    message: `PR #${c.prNumber} のCIが時間内に完了しなかったため自動マージを保留しました。`,
  });
  return 'timed_out';
}
