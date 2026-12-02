/**
 * watch-metrics-ci
 *
 * From develop's required workflow runs (task 1651): how long develop was red,
 * how often it turned red and an estimate of why. gh is injected — the real
 * access lives in watch-metrics-ci-gh.
 */
import { createLogger } from '../../../config/logger';
import { REQUIRED_WORKFLOWS, RUN_LIST_LIMIT } from './watch-metrics-ci-gh';
import { DAY_MS, WINDOW_COUNT, windowIndex, zeroSeries, type Series } from './watch-metrics-trend';

const log = createLogger('reporting:watch-metrics-ci');

/** Whole CI lookup budget, so the morning report is never held up. */
const CI_DEADLINE_MS = 120_000;

/** One run as returned by `gh run list`. */
export interface CiRunRow {
  databaseId: number;
  headSha: string;
  displayTitle: string;
  conclusion: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  attempt: number;
}

/** One pull request as returned by the commit-pulls API. */
export interface CiPull {
  merge_commit_sha: string | null;
  head: { ref: string };
}

/** Result of one attempt of a run. */
export interface CiAttempt {
  conclusion: string | null;
  updatedAt: string;
}

/** Repository and gh access; every lookup returns null on failure. */
export interface CiMetricsDeps {
  resolveRepo(): Promise<string | null>;
  listRuns(cwd: string, workflow: string): Promise<CiRunRow[] | null>;
  viewAttempt(cwd: string, runId: number, attempt: number): Promise<CiAttempt | null>;
  commitPulls(cwd: string, sha: string): Promise<CiPull[] | null>;
}

export const CI_CAUSES = ['agent', 'direct', 'environment', 'supervisor', 'unknown'] as const;
export type CiCause = (typeof CI_CAUSES)[number];

export interface CiRedSummary {
  redMs: Series;
  redCount: Series;
  /** Estimated cause of each turn to red; filled for the two shown windows only. */
  causes: Record<CiCause, Series>;
}

/** A moment one workflow turned from green to red. */
interface Onset {
  sha: string;
  title: string;
  at: number;
  workflow: string;
}

const RED = new Set(['failure', 'timed_out', 'startup_failure']);

/** One attempt of one run, as a point where develop's state may change. */
interface AttemptEvent {
  run: CiRunRow;
  attempt: number;
  conclusion: string | null;
  at: number;
}

/** Which of two runs was created first. */
function compareRuns(a: CiRunRow, b: CiRunRow): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.databaseId - b.databaseId;
}

function scanWorkflow(
  workflow: string,
  runs: CiRunRow[],
  earlierAttempts: Map<number, CiAttempt[]>,
  now: number,
): { intervals: Array<[number, number]>; onsets: Onset[] } {
  const events: AttemptEvent[] = [];
  for (const run of runs) {
    (earlierAttempts.get(run.databaseId) ?? []).forEach((a, i) => {
      events.push({ run, attempt: i + 1, conclusion: a.conclusion, at: Date.parse(a.updatedAt) });
    });
    if (run.status !== 'completed') continue;
    const at = Date.parse(run.updatedAt);
    events.push({ run, attempt: run.attempt, conclusion: run.conclusion, at });
  }
  // NOTE: Ordered by when each attempt finished, not by when its run was created:
  // a rerun is a separate result that arrives later than newer pushes.
  events.sort((a, b) => a.at - b.at || compareRuns(a.run, b.run) || a.attempt - b.attempt);

  const intervals: Array<[number, number]> = [];
  const onsets: Onset[] = [];
  let redSince: number | null = null;
  let deciding: CiRunRow | null = null;
  for (const { run, conclusion, at } of events) {
    const isRed = conclusion !== null && RED.has(conclusion);
    // Cancelled and the like are no verdict, so they do not become the newest run either.
    if (!isRed && conclusion !== 'success') continue;
    // NOTE: develop's state is that of the newest push with a result; an older
    // commit rerun afterwards neither reopens nor closes the red.
    if (deciding && compareRuns(run, deciding) < 0) continue;
    deciding = run;
    if (isRed && redSince === null) {
      redSince = at;
      onsets.push({ sha: run.headSha, title: run.displayTitle, at, workflow });
    } else if (!isRed && redSince !== null) {
      intervals.push([redSince, at]);
      redSince = null;
    }
  }
  if (redSince !== null) intervals.push([redSince, now]);
  return { intervals, onsets };
}

/** Red time per window of the union of all intervals. */
function redMsByWindow(intervals: Array<[number, number]>, now: number): Series {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  const out = zeroSeries();
  for (let i = 0; i < WINDOW_COUNT; i++) {
    const to = now - i * DAY_MS;
    for (const [start, end] of merged) {
      out[i]! += Math.max(0, Math.min(end, to) - Math.max(start, to - DAY_MS));
    }
  }
  return out;
}

function causeOfBranch(branch: string): CiCause {
  if (/^(feature|bugfix|chore)\/t\d+-/.test(branch)) return 'agent';
  if (branch.startsWith('dependabot/')) return 'unknown';
  return 'supervisor';
}

async function classifyOnset(
  deps: CiMetricsDeps,
  cwd: string,
  onsets: Onset[],
  runsByWorkflow: Map<string, CiRunRow[]>,
): Promise<CiCause> {
  const { sha, title } = onsets[0]!;
  const passedLater = onsets.every((o) =>
    runsByWorkflow
      .get(o.workflow)!
      .some((r) => r.headSha === sha && r.status === 'completed' && r.conclusion === 'success'),
  );
  if (passedLater) return 'environment';
  const merge = /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(title);
  if (merge) return causeOfBranch(merge[1]!);
  try {
    const pulls = await deps.commitPulls(cwd, sha);
    if (!pulls) return 'unknown';
    if (pulls.length === 0) return 'direct';
    const own = pulls.find((p) => p.merge_commit_sha === sha);
    return own ? causeOfBranch(own.head.ref) : 'unknown';
  } catch (err) {
    log.warn({ err, sha }, '[daily-report] Commit pull lookup failed');
    return 'unknown';
  }
}

async function collect(
  deps: CiMetricsDeps,
  now: Date,
  expired: () => boolean,
): Promise<CiRedSummary> {
  const rangeStart = now.getTime() - WINDOW_COUNT * DAY_MS;
  const cwd = await deps.resolveRepo();
  if (!cwd) throw new Error('no repository with the required workflows');

  const runsByWorkflow = new Map<string, CiRunRow[]>();
  const intervals: Array<[number, number]> = [];
  const onsets: Onset[] = [];
  for (const { name } of REQUIRED_WORKFLOWS) {
    if (expired()) throw new Error('deadline');
    const runs = await deps.listRuns(cwd, name);
    // No run at all means the query is wrong, not that develop was never red.
    if (!runs || runs.length === 0) throw new Error(`no runs for ${name}`);
    const reachesBack = runs.some(
      (r) =>
        Date.parse(r.createdAt) < rangeStart &&
        r.status === 'completed' &&
        (r.conclusion === 'success' || (r.conclusion !== null && RED.has(r.conclusion))),
    );
    if (runs.length >= RUN_LIST_LIMIT && !reachesBack) throw new Error(`truncated: ${name}`);

    // The list shows only the latest attempt, so every earlier one is read.
    const earlierAttempts = new Map<number, CiAttempt[]>();
    for (const run of runs) {
      if (run.attempt <= 1 || Date.parse(run.updatedAt) < rangeStart) continue;
      const attempts: CiAttempt[] = [];
      for (let n = 1; n < run.attempt; n++) {
        if (expired()) throw new Error('deadline');
        const attempt = await deps.viewAttempt(cwd, run.databaseId, n);
        if (!attempt) throw new Error(`attempt unreadable: ${run.databaseId}#${n}`);
        attempts.push(attempt);
      }
      earlierAttempts.set(run.databaseId, attempts);
    }
    runsByWorkflow.set(name, runs);
    const scanned = scanWorkflow(name, runs, earlierAttempts, now.getTime());
    intervals.push(...scanned.intervals);
    onsets.push(...scanned.onsets);
  }

  const bySha = new Map<string, Onset[]>();
  for (const onset of [...onsets].sort((a, b) => a.at - b.at)) {
    bySha.set(onset.sha, [...(bySha.get(onset.sha) ?? []), onset]);
  }
  const redCount = zeroSeries();
  const causes = Object.fromEntries(CI_CAUSES.map((c) => [c, zeroSeries()])) as Record<
    CiCause,
    Series
  >;
  for (const group of bySha.values()) {
    const i = windowIndex(new Date(group[0]!.at), now);
    if (i === null) continue;
    redCount[i]!++;
    // Only two windows are shown, so older ones cost no gh call.
    if (i > 1) continue;
    if (expired()) throw new Error('deadline');
    causes[await classifyOnset(deps, cwd, group, runsByWorkflow)][i]!++;
  }
  return { redMs: redMsByWindow(intervals, now.getTime()), redCount, causes };
}

/**
 * Red time and turns to red of develop's required workflows.
 *
 * @param deps - Repository and gh access / リポジトリと gh の呼び出し
 * @param now - Anchor time / 基準時刻
 * @param opts.deadlineMs - Overall budget (tests) / 全体の期限
 * @returns Summary / 集計
 * @throws {Error} When the history cannot be read completely / 履歴を取り切れない場合
 */
export async function loadCiRedSummary(
  deps: CiMetricsDeps,
  now: Date,
  opts: { deadlineMs?: number } = {},
): Promise<CiRedSummary> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error('deadline'));
    }, opts.deadlineMs ?? CI_DEADLINE_MS);
  });
  try {
    return await Promise.race([collect(deps, now, () => timedOut), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
