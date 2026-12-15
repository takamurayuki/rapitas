/**
 * PostMergeDefectEvidence
 *
 * Fetches the facts the post-merge defect signals judge: the auto-merged
 * population (DB), develop CI history (`gh`) and later commits (`git log`).
 * Read-only and not responsible for judging; every failure or exceeded limit is
 * returned as `null` plus a reason, never as "clean".
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CiRun, FollowUpCommit } from './post-merge-defect-signals';

const execFileAsync = promisify(execFile);

/** develop's required workflow; `name` must equal the workflow file's `name:`. */
export const CI_WORKFLOW = 'Test and Lint';
/** Runs fetched by the one list call per repository. */
export const RUN_LIST_LIMIT = 300;
const SHA_RE = /^[0-9a-f]{40}$/;

export type FetchFailReason =
  | 'fetch_failed'
  | 'limit_exceeded'
  | 'invalid_sha'
  | 'no_merge_sha'
  | 'no_repo'
  | 'order_unknown';

/** One auto-merged task (latest merge) with the facts the signals need. */
export interface MergedTask {
  taskId: number;
  mergedAt: string;
  mergeSha: string | null;
  prNumber: number | null;
  branchName: string | null;
  revertSha: string | null;
  failureKind: string | null;
  /** Repository working directory used for `gh` and `git`; null when unknown. */
  cwd: string | null;
}

/** CI history for one merge; `runs === null` means not fetched, with the reason. */
export interface CiOutcome {
  runs: CiRun[] | null;
  reason: FetchFailReason | null;
}

/** Runs a command with an argument array (no shell) and returns stdout. */
export type CommandRunner = (args: string[], cwd: string, timeoutMs?: number) => Promise<string>;
export type CiHistoryFetcher = (
  merges: MergedTask[],
  budget: CallBudget,
) => Promise<Map<number, CiOutcome>>;
export type FollowUpFetcher = (
  cwd: string,
  sinceIso: string,
  timeoutMs?: number,
) => Promise<FollowUpCommit[] | null>;

/** Per-request ceilings on external calls. */
export interface Limits {
  maxCalls: number;
  maxMs: number;
}
export const DEFAULT_LIMITS: Limits = { maxCalls: 100, maxMs: 60_000 };

/** Shared call and time budget of one endpoint request. */
export class CallBudget {
  private calls = 0;
  private readonly startedAt: number;

  constructor(
    private readonly limits: Limits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  /** Milliseconds left before the time limit (never negative). */
  remainingMs(): number {
    return Math.max(0, this.limits.maxMs - (this.now() - this.startedAt));
  }

  /** True once the time limit has passed, also for a call that started before it. */
  expired(): boolean {
    return this.now() - this.startedAt > this.limits.maxMs;
  }

  /** Takes one call; false once the call count or the elapsed time is over the limit. */
  tryTake(): boolean {
    if (this.calls >= this.limits.maxCalls) return false;
    if (this.now() - this.startedAt > this.limits.maxMs) return false;
    this.calls += 1;
    return true;
  }
}

/** Real gh. */
export const runGh: CommandRunner = async (args, cwd, timeoutMs = 30_000) => {
  // No shell: workflow names contain spaces. Absolute path on Windows as gh may not be on PATH.
  const gh = process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : 'gh';
  const { stdout } = await execFileAsync(gh, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
};

/** Real git (read-only commands only). */
export const runGit: CommandRunner = async (args, cwd, timeoutMs = 30_000) => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
};

type Fetched<T> = { ok: true; data: T } | { ok: false; reason: FetchFailReason };

async function ghJson<T>(
  run: CommandRunner,
  budget: CallBudget,
  cwd: string,
  args: string[],
): Promise<Fetched<T>> {
  if (!budget.tryTake()) return { ok: false, reason: 'limit_exceeded' };
  try {
    // Each call may use at most the 30s default and never more than the time left.
    const out = await run(args, cwd, Math.max(1, Math.min(30_000, budget.remainingMs())));
    // A call that began in time but finished after the deadline is not trusted.
    if (budget.expired()) return { ok: false, reason: 'limit_exceeded' };
    return { ok: true, data: JSON.parse(out) as T };
  } catch {
    // A runner killed by its (remaining-time) timeout is a limit hit, not a gh failure.
    return { ok: false, reason: budget.expired() ? 'limit_exceeded' : 'fetch_failed' };
  }
}

interface RawRun {
  databaseId: number;
  headSha: string;
  conclusion?: string | null;
  createdAt: string;
}

const toCiRun = (r: RawRun, failedJobs: string[] = [], mergesInRun = 1): CiRun => ({
  sha: r.headSha,
  conclusion: r.conclusion ?? '',
  failedJobs,
  createdAt: r.createdAt,
  mergesInRun,
});

const RUN_FIELDS = 'databaseId,headSha,conclusion,createdAt';
const failure = (reason: FetchFailReason): CiOutcome => ({ runs: null, reason });

/**
 * Builds the gh-backed CI history fetcher. One list call per repository gives the
 * neighbouring runs; a merge missing from it gets its own `--commit` call; a red
 * run gets one `run view` for its failed job names. All calls share the budget.
 *
 * @param run - gh runner (tests inject a fake) / gh の実行器
 * @returns Fetcher keyed by task id / タスクIDごとの取得結果
 */
export function createGhCiHistoryFetcher(run: CommandRunner = runGh): CiHistoryFetcher {
  return async (merges, budget) => {
    const out = new Map<number, CiOutcome>();
    const byCwd = new Map<string, MergedTask[]>();
    for (const m of merges) {
      if (!m.mergeSha) out.set(m.taskId, failure('no_merge_sha'));
      else if (!SHA_RE.test(m.mergeSha)) out.set(m.taskId, failure('invalid_sha'));
      else if (!m.cwd) out.set(m.taskId, failure('no_repo'));
      else byCwd.set(m.cwd, [...(byCwd.get(m.cwd) ?? []), m]);
    }
    for (const [cwd, group] of byCwd) {
      const list = await ghJson<RawRun[]>(run, budget, cwd, [
        ...['run', 'list', '--branch', 'develop', '--event', 'push'],
        ...['--workflow', CI_WORKFLOW, '--limit', String(RUN_LIST_LIMIT), '--json', RUN_FIELDS],
      ]);
      for (const m of group) {
        out.set(
          m.taskId,
          list.ok ? await historyFor(run, budget, cwd, m, list.data, group) : failure(list.reason),
        );
      }
    }
    return out;
  };
}

async function historyFor(
  run: CommandRunner,
  budget: CallBudget,
  cwd: string,
  merge: MergedTask,
  listed: RawRun[],
  group: MergedTask[],
): Promise<CiOutcome> {
  const sha = merge.mergeSha as string;
  let raw = [...listed];
  if (!raw.some((r) => r.headSha === sha)) {
    const own = await ghJson<RawRun[]>(run, budget, cwd, [
      ...['run', 'list', '--branch', 'develop', '--event', 'push', '--commit', sha],
      ...['--workflow', CI_WORKFLOW, '--json', RUN_FIELDS],
    ]);
    if (!own.ok) return failure(own.reason);
    raw = [...raw, ...own.data];
  }
  raw.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const targetIdx = raw.map((r) => r.headSha).lastIndexOf(sha);
  if (targetIdx < 0) return { runs: raw.map((r) => toCiRun(r)), reason: null };
  const target = raw[targetIdx];
  let failedJobs: string[] = [];
  if (target.conclusion === 'failure') {
    const view = await ghJson<{ jobs?: Array<{ name: string; conclusion?: string | null }> }>(
      run,
      budget,
      cwd,
      ['run', 'view', String(target.databaseId), '--json', 'jobs'],
    );
    if (!view.ok) return failure(view.reason);
    failedJobs = (view.data.jobs ?? [])
      .filter((j) => j.conclusion === 'failure')
      .map((j) => j.name);
  }
  const prev = raw
    .slice(0, targetIdx)
    .filter((r) => r.conclusion !== 'cancelled' && r.headSha !== sha)
    .pop();
  const next = raw.slice(targetIdx + 1).find((r) => r.headSha !== sha);
  // Without a following run the red run's span is open-ended; never assume it is a single merge.
  // Runs created at the same instant have no recoverable order, so input order must not decide.
  const tied = raw.some(
    (r, i) => i !== targetIdx && Date.parse(r.createdAt) === Date.parse(target.createdAt),
  );
  // The comparison run has the same problem: a tie there makes "was it green before?" depend on input order.
  const prevTied =
    prev !== undefined &&
    raw.some(
      (r) =>
        r !== prev &&
        r.headSha !== sha &&
        r.conclusion !== 'cancelled' &&
        Date.parse(r.createdAt) === Date.parse(prev.createdAt),
    );
  if (target.conclusion === 'failure' && (!next || tied || prevTied)) {
    return failure('order_unknown');
  }
  const lower = prev ? Date.parse(prev.createdAt) : Number.NEGATIVE_INFINITY;
  const upper = next ? Date.parse(next.createdAt) : Number.POSITIVE_INFINITY;
  const hasOwnRun = new Set(raw.map((r) => r.headSha));
  // This run also covers a known auto merge with no run of its own landed between the neighbours.
  const covered = (g: MergedTask): boolean => {
    const t = Date.parse(g.mergedAt);
    const own = g.taskId === merge.taskId || !hasOwnRun.has(g.mergeSha as string);
    return own && t > lower && t < upper;
  };
  const mergesInRun = prev ? Math.max(1, group.filter(covered).length) : 1;
  const runs = raw.map((r, i) =>
    i === targetIdx ? toCiRun(r, failedJobs, mergesInRun) : toCiRun(r),
  );
  return { runs, reason: null };
}

/**
 * Builds the `git log` based follow-up commit fetcher (read-only).
 *
 * @param run - git runner (tests inject a fake) / git の実行器
 * @returns Fetcher returning `null` on any failure / 失敗時は null を返す取得関数
 */
export function createGitFollowUpFetcher(run: CommandRunner = runGit): FollowUpFetcher {
  return async (cwd, sinceIso, timeoutMs) => {
    const since = Date.parse(sinceIso);
    if (Number.isNaN(since)) return null;
    try {
      const stdout = await run(
        ['log', `--since=${new Date(since).toISOString()}`, '--format=%H%x1f%cI%x1f%B%x1e'],
        cwd,
        timeoutMs,
      );
      return stdout
        .split('\x1e')
        .map((rec) => rec.trim())
        .filter((rec) => rec.length > 0)
        .map((rec) => {
          const [sha, committedAt, ...rest] = rec.split('\x1f');
          return { sha, committedAt, message: rest.join('\x1f') };
        });
    } catch {
      return null;
    }
  };
}

export { fetchMergedPopulation } from './post-merge-defect-population';
