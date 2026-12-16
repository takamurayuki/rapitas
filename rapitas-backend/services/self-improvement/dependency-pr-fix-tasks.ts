/**
 * dependency-pr-fix-tasks
 *
 * Pure rules for filing "fix this dependency PR" tasks: how a gh PR list is
 * parsed, whether a PR's required checks have settled as failed, and which PRs
 * get a task or have a leftover task cancelled. Not responsible for calling gh,
 * the DB, or the task body (dependency-pr-fix-task-job / -payload).
 */

/** Cap on unfinished tasks of this kind; a third is never filed. */
export const MAX_OPEN_FIX_TASKS = 2;

/** Title prefix of the tasks this job files. */
export const TITLE_PREFIX = '[Dependency PR]';

export const MARKER_PREFIX = '<!-- dependency-pr-fix-key: ';
const MARKER_RE = /^<!-- dependency-pr-fix-key: pr-(\d+) -->/;

/** Status values that mean the task is finished. */
const TERMINAL_STATUSES = new Set(['done', 'completed', 'cancelled']);

/** Check-run conclusions that mean the check failed for good. */
const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);
/** Conclusions that are neither a pass nor a failure worth a task (a person can rerun them). */
const UNCONFIRMED_CONCLUSIONS = new Set(['CANCELLED', 'ACTION_REQUIRED']);

/** Conclusions of a completed run that count as passing. */
const PASSED_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED', 'STALE']);

export type CheckState = 'pending' | 'failure' | 'unconfirmed' | 'success';

/** One check of a PR head, reduced to the name and what it came to. */
export interface CheckEntry {
  name: string;
  state: CheckState;
}

/** An open Dependabot PR as the job needs it. */
export interface DependencyPr {
  number: number;
  title: string;
  url: string;
  checks: CheckEntry[];
}

export type ParseResult = { ok: true; prs: DependencyPr[] } | { ok: false; reason: string };

export type SkipReason =
  | 'checks_running'
  | 'checks_unconfirmed'
  | 'checks_passing'
  | 'already_filed'
  | 'major_update'
  | 'update_type_unknown'
  | 'limit_reached'
  | 'create_failed'
  | 'no_enabled_theme';

/** A task already filed for a PR. */
export interface ExistingFixTask {
  taskId: number;
  prNumber: number;
  status: string;
  /** True only while the task has not been started (status todo, workflow draft or unset). */
  notStarted: boolean;
}

export interface PlannedFiling {
  pr: DependencyPr;
  failedChecks: string[];
}

export interface FilingDecision {
  toFile: PlannedFiling[];
  /** Unstarted tasks whose PR is no longer open. */
  toCancel: ExistingFixTask[];
  skipped: { key: string; reason: SkipReason }[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function parseCheck(raw: unknown): CheckEntry | null {
  if (!isRecord(raw)) return null;
  // CheckRun: name + status + conclusion.
  if (typeof raw.name === 'string' && typeof raw.status === 'string') {
    if (raw.status !== 'COMPLETED') return { name: raw.name, state: 'pending' };
    const conclusion = typeof raw.conclusion === 'string' ? raw.conclusion : '';
    if (FAILED_CONCLUSIONS.has(conclusion)) return { name: raw.name, state: 'failure' };
    if (UNCONFIRMED_CONCLUSIONS.has(conclusion)) return { name: raw.name, state: 'unconfirmed' };
    // A completed run with a missing or unknown conclusion is not read as a pass.
    if (PASSED_CONCLUSIONS.has(conclusion)) return { name: raw.name, state: 'success' };
    return null;
  }
  // StatusContext: context + state.
  if (typeof raw.context === 'string' && typeof raw.state === 'string') {
    if (raw.state === 'FAILURE' || raw.state === 'ERROR')
      return { name: raw.context, state: 'failure' };
    if (raw.state === 'PENDING' || raw.state === 'EXPECTED')
      return { name: raw.context, state: 'pending' };
    if (raw.state === 'SUCCESS') return { name: raw.context, state: 'success' };
  }
  return null;
}

/**
 * Parses the JSON of `gh pr list --json number,title,url,statusCheckRollup`.
 * Any unexpected shape fails the whole list, so a changed gh output is never
 * read as "no failing PRs".
 *
 * @param raw - Parsed gh JSON / gh の JSON
 * @returns The PRs, or why the shape was not accepted / PR 一覧か失敗理由
 */
export function parseDependencyPrList(raw: unknown): ParseResult {
  if (!Array.isArray(raw)) return { ok: false, reason: 'gh pr list did not return an array' };
  const prs: DependencyPr[] = [];
  for (const [i, item] of raw.entries()) {
    if (!isRecord(item)) return { ok: false, reason: `pr[${i}] is not an object` };
    const { number, title, url, statusCheckRollup } = item;
    if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
      return { ok: false, reason: `pr[${i}] has no valid number` };
    }
    if (typeof title !== 'string' || typeof url !== 'string') {
      return { ok: false, reason: `pr[${i}] lacks a string title/url` };
    }
    if (!Array.isArray(statusCheckRollup)) {
      return { ok: false, reason: `pr[${i}] has no statusCheckRollup array` };
    }
    const checks: CheckEntry[] = [];
    for (const [j, c] of statusCheckRollup.entries()) {
      const entry = parseCheck(c);
      if (!entry) return { ok: false, reason: `pr[${i}].statusCheckRollup[${j}] is not a check` };
      checks.push(entry);
    }
    prs.push({ number, title, url, checks });
  }
  return { ok: true, prs };
}

/** Marker line that ties a task to one PR. */
export function formatMarker(prNumber: number): string {
  return `${MARKER_PREFIX}pr-${prNumber} -->`;
}

/**
 * Reads the PR number back from a task description.
 *
 * @param description - Task description / タスク説明
 * @returns The PR number, or null without a marker / PR 番号
 */
export function parseMarker(description: string | null): number | null {
  const m = MARKER_RE.exec(description ?? '');
  return m ? Number(m[1]) : null;
}

/** Whether a task status means the task is finished. */
export function isTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Whether a stored task has not been started: still `todo` and with no
 * workflow progress beyond `draft`.
 *
 * @param status - Task.status / タスクの状態
 * @param workflowStatus - Task.workflowStatus / ワークフローの状態
 * @returns True when nothing has been done on it / 未着手なら true
 */
export function isNotStarted(status: string, workflowStatus: string | null): boolean {
  return status === 'todo' && (workflowStatus === null || workflowStatus === 'draft');
}

/**
 * Classifies a Dependabot title ("Bump x from 1.2.3 to 2.0.0").
 *
 * @param title - PR title / PR タイトル
 * @returns major, or not_major, or unknown when the versions cannot be read
 */
export function classifyUpdate(title: string): 'major' | 'not_major' | 'unknown' {
  const m = /\bfrom v?(\d+)\S* to v?(\d+)/i.exec(title);
  if (!m) return 'unknown';
  return Number(m[2]) > Number(m[1]) ? 'major' : 'not_major';
}

type Verdict =
  | { kind: 'failed'; failedChecks: string[] }
  | { kind: 'running' | 'unconfirmed' | 'passing' };

/**
 * Whether the blocking checks of one PR have settled as failed.
 *
 * NOTE: A `required` name that has not reported keeps the PR out, but a
 * `conditional` one is ignored — it is path-filtered and never reports on some
 * PRs. Anything still running, or cancelled, keeps the PR out too.
 */
function judgeChecks(
  pr: DependencyPr,
  blocking: ReadonlySet<string>,
  required: readonly string[],
): Verdict {
  // A `required` check that has not reported yet may still fail the other way: wait.
  if (required.some((n) => !pr.checks.some((c) => c.name === n))) return { kind: 'running' };
  const seen = pr.checks.filter((c) => blocking.has(c.name));
  if (seen.length === 0) return { kind: 'running' };
  if (seen.some((c) => c.state === 'pending')) return { kind: 'running' };
  if (seen.some((c) => c.state === 'unconfirmed')) return { kind: 'unconfirmed' };
  const failed = [...new Set(seen.filter((c) => c.state === 'failure').map((c) => c.name))];
  return failed.length > 0 ? { kind: 'failed', failedChecks: failed } : { kind: 'passing' };
}

/**
 * Decides which PRs get a fix task and which leftover tasks are cancelled.
 *
 * @param input.prs - Open Dependabot PRs / 開いている依存 PR
 * @param input.blockingChecks - Names whose failure blocks the merge / 必須検査名
 * @param input.requiredChecks - Names that must have reported / 必ず報告される検査名
 * @param input.existing - Tasks of this kind already stored / 既存タスク
 * @returns Filings, cancellations and the reason each PR was passed over / 判定
 */
export function decideDependencyPrFilings(input: {
  prs: DependencyPr[];
  blockingChecks: readonly string[];
  /** Subset of blockingChecks that runs on every PR (default: none). */
  requiredChecks?: readonly string[];
  existing: ExistingFixTask[];
}): FilingDecision {
  const blocking = new Set(input.blockingChecks);
  const openNumbers = new Set(input.prs.map((p) => p.number));
  const unfinished = input.existing.filter((t) => !isTerminalStatus(t.status));
  const toCancel = unfinished.filter((t) => !openNumbers.has(t.prNumber) && t.notStarted);
  const cancelIds = new Set(toCancel.map((t) => t.taskId));
  const alive = unfinished.filter((t) => !cancelIds.has(t.taskId));
  const filedPrs = new Set(alive.map((t) => t.prNumber));
  let capacity = Math.max(0, MAX_OPEN_FIX_TASKS - alive.length);

  const toFile: PlannedFiling[] = [];
  const skipped: FilingDecision['skipped'] = [];
  for (const pr of [...input.prs].sort((a, b) => a.number - b.number)) {
    const key = `pr-${pr.number}`;
    if (filedPrs.has(pr.number)) {
      skipped.push({ key, reason: 'already_filed' });
      continue;
    }
    const verdict = judgeChecks(pr, blocking, input.requiredChecks ?? []);
    if (verdict.kind !== 'failed') {
      const reason = {
        running: 'checks_running',
        unconfirmed: 'checks_unconfirmed',
        passing: 'checks_passing',
      } as const;
      skipped.push({ key, reason: reason[verdict.kind] });
      continue;
    }
    const update = classifyUpdate(pr.title);
    if (update !== 'not_major') {
      skipped.push({ key, reason: update === 'major' ? 'major_update' : 'update_type_unknown' });
      continue;
    }
    if (capacity <= 0) {
      skipped.push({ key, reason: 'limit_reached' });
      continue;
    }
    capacity -= 1;
    toFile.push({ pr, failedChecks: verdict.failedChecks });
  }
  return { toFile, toCancel, skipped };
}
