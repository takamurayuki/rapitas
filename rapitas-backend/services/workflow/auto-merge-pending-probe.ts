/**
 * auto-merge-pending-probe
 *
 * Decides whether a CI wait that ran past the timeout window is really over:
 * one `gh pr view` read (state, merge state, head commit date), the latest
 * conflict-filed record, and a pure precedence decision. It records and notifies
 * nothing — auto-merge-pending-timeout owns that.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '../../config/logger';

// NOTE: Not imported from auto-merge-checks — ~11 test files replace that module wholesale
// with mock.module, and a missing export would stop each of them. Same value as ghPath().
const GH = process.platform === 'win32' ? '"C:\\Program Files\\GitHub CLI\\gh.exe"' : 'gh';

const execAsync = promisify(exec);
const log = createLogger('workflow:auto-merge-pending-probe');

/** CI wait window; mirrored by PENDING_TIMEOUT_MS in auto-merge-pending-timeout. */
const WINDOW_MS = 90 * 60 * 1000;

/** How long a DIRTY PR after a conflict filing is excused from the CI timeout. */
export const CONFLICT_SUPPRESS_MAX_MS = 6 * 60 * 60 * 1000;

/** How long GitHub's UNKNOWN (still computing) merge state is excused. */
export const UNKNOWN_SUPPRESS_MAX_MS = 30 * 60 * 1000;

/** What one GitHub read returned. */
export interface PrWaitProbe {
  /** PR lifecycle state, lower-cased. */
  state: string | null;
  /** mergeStateStatus, upper-cased. */
  mergeState: string | null;
  /** committedDate of the newest commit (epoch ms), or null. */
  headCommittedAt: number | null;
  /** headRefOid — the head SHA, or null when absent. */
  headSha: string | null;
}

/** Runs one `gh pr view` and returns its stdout. */
export type PrViewRunner = (cwd: string, prNumber: number, fields: string) => Promise<string>;

const defaultRunner: PrViewRunner = async (cwd, prNumber, fields) =>
  (await execAsync(`${GH} pr view ${prNumber} --json ${fields}`, { cwd, encoding: 'utf8' })).stdout;

let runnerOverride: PrViewRunner | null = null;

/** Replace the gh runner for every later read; pass null to restore (tests only). */
export function setPrViewRunnerForTests(r: PrViewRunner | null): void {
  runnerOverride = r;
}

/**
 * Read state, merge state, head SHA and the newest commit date in a single `gh pr view`.
 *
 * @param cwd - Repo working directory. / 作業ディレクトリ
 * @param prNumber - PR number. / PR番号
 * @param run - gh runner (injectable). / gh 実行関数
 * @returns The probe, or null when gh failed or printed unparsable output. / 読み取り結果
 */
export async function readPrWaitProbe(
  cwd: string,
  prNumber: number,
  run: PrViewRunner = runnerOverride ?? defaultRunner,
): Promise<PrWaitProbe | null> {
  try {
    const stdout = await run(cwd, prNumber, 'state,mergeStateStatus,headRefOid,commits');
    const p = JSON.parse(stdout) as {
      state?: string;
      mergeStateStatus?: string;
      headRefOid?: string;
      commits?: Array<{ committedDate?: string }>;
    };
    const last = p.commits?.length ? p.commits[p.commits.length - 1] : undefined;
    const ms = last?.committedDate ? Date.parse(last.committedDate) : NaN;
    return {
      state: p.state?.toLowerCase() ?? null,
      mergeState: p.mergeStateStatus?.toUpperCase() ?? null,
      headCommittedAt: Number.isNaN(ms) ? null : ms,
      headSha: p.headRefOid || null,
    };
  } catch (err) {
    log.warn({ err, prNumber }, '[auto-merge] Failed to read PR wait probe');
    return null;
  }
}

/**
 * Time of the newest conflict-filed record made after the wait began.
 *
 * @param taskId - Task id. / タスクID
 * @param since - Start of the current wait; older records are ignored. / 待ちの起点
 * @returns Epoch ms, or null when none exists or the read failed. / 競合起票の時刻
 */
export async function readConflictFiledAt(taskId: number, since: number): Promise<number | null> {
  try {
    // Loaded lazily so a partial config/database mock in an unrelated test cannot break import.
    const { prisma } = await import('../../config/database');
    const row = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: 'auto_merge_conflict_filed', createdAt: { gt: new Date(since) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return row?.createdAt.getTime() ?? null;
  } catch (err) {
    log.warn({ err, taskId }, '[auto-merge] Failed to read conflict-filed record');
    return null;
  }
}

/** Inputs of {@link decidePendingWait}. */
export interface PendingWaitInput {
  now: number;
  since: number;
  mergeState: string | null;
  headCommittedAt: number | null;
  /** When the head SHA was seen changing (auto-merge-head-watch), or null. */
  headChangedAt?: number | null;
  conflictFiledAt: number | null;
}

/**
 * Precedence: conflict DIRTY (6 h cap) → conflict UNKNOWN (30 min cap) → a head
 * commit newer than `since` restarts the window → otherwise time out.
 *
 * NOTE: An old commit date can only make the timeout come sooner, never later:
 * the restart applies only while `now - headCommittedAt` is inside the window.
 * Future dates are ignored so a skewed clock cannot wait forever.
 *
 * @param i - Times and merge state. / 時刻とマージ状態
 * @returns 'waiting' to keep waiting, 'timed_out' to record the CI timeout. / 判定
 */
export function decidePendingWait(i: PendingWaitInput): 'waiting' | 'timed_out' {
  // A SHA change seen by the watcher beats the commit date, which can be old at push time.
  const changed =
    i.headChangedAt != null && i.headChangedAt <= i.now && i.headChangedAt > i.since
      ? i.headChangedAt
      : null;
  const dated =
    i.headCommittedAt !== null && i.headCommittedAt > i.since && i.headCommittedAt <= i.now
      ? i.headCommittedAt
      : null;
  const head = changed ?? dated;
  if (i.conflictFiledAt !== null) {
    if (i.mergeState === 'DIRTY' && i.now - i.conflictFiledAt <= CONFLICT_SUPPRESS_MAX_MS) {
      return 'waiting';
    }
    if (
      i.mergeState === 'UNKNOWN' &&
      i.now - Math.max(i.conflictFiledAt, head ?? 0) <= UNKNOWN_SUPPRESS_MAX_MS
    ) {
      return 'waiting';
    }
  }
  if (head !== null && i.now - head <= WINDOW_MS) return 'waiting';
  return 'timed_out';
}
