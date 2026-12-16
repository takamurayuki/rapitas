/**
 * dependency-pr-fix-task-job
 *
 * Periodic `dependency_pr_fix_tasks` backlog job: reads the open Dependabot PRs
 * through gh and files a fix task for each one whose required checks failed for
 * good, and cancels unstarted tasks whose PR has closed.
 * Not responsible for the filing rules (dependency-pr-fix-tasks.ts) or the task
 * body (dependency-pr-fix-task-payload.ts).
 */
import { createLogger } from '../../config/logger';
import type { CreateTaskInput } from '../task/task-mutation.types';
import { PR_LIST_LIMIT, defaultDeps } from './dependency-pr-fix-task-deps';
import {
  chooseTargetTheme,
  describeThemeFailures,
  type ThemeResolveFailure,
} from './repo-theme-selection';
import { buildDependencyPrTaskPayload } from './dependency-pr-fix-task-payload';
import {
  decideDependencyPrFilings,
  isNotStarted,
  parseDependencyPrList,
  parseMarker,
  type DependencyPr,
  type ExistingFixTask,
  type SkipReason,
} from './dependency-pr-fix-tasks';

const log = createLogger('self-improvement:dependency-pr-fix-tasks');

const REPO_NAME_RE = /^[\w.-]+\/[\w.-]+$/;

/** A task row as the dedupe lookup needs it. */
export interface StoredFixTask {
  id: number;
  description: string | null;
  status: string;
  workflowStatus: string | null;
}

/** Everything the job touches outside itself; tests replace all of it. */
export interface DependencyPrJobDeps {
  /** `owner/name` of the repo at `workingDirectory` (default: this checkout), or null. */
  resolveRepo(workingDirectory?: string): Promise<string | null>;
  /** Themes whose auto-run is enabled and not switched off for this job. */
  listEnabledThemes(): Promise<{ id: number; workingDirectory: string }[]>;
  /** Parsed gh JSON of the open Dependabot PRs. */
  fetchPullRequests(repo: string): Promise<unknown>;
  /** Names of the checks that block a merge; throws when the definition is unreadable. */
  loadBlockingChecks(): Promise<{ blocking: string[]; required: string[] }>;
  listFixTasks(): Promise<StoredFixTask[]>;
  createTask(input: CreateTaskInput): Promise<unknown>;
  /** Re-reads one task so a task started meanwhile is not cancelled. */
  getFixTask(id: number): Promise<StoredFixTask | null>;
  /** Cancels only while the task is still unstarted; false when it was started meanwhile. */
  cancelTask(id: number): Promise<boolean>;
}

/** Outcome of one run; `failure` is set only when nothing could be decided. */
export interface DependencyPrJobResult {
  filed: number;
  cancelled: number;
  skipped: { key: string; reason: SkipReason }[];
  failure: string | null;
  /** Themes skipped because their repo could not be resolved (another theme was used). */
  themeFailures?: ThemeResolveFailure[];
}

function fail(failure: string): DependencyPrJobResult {
  log.warn({ failure }, 'Dependency PR fix task job did not run');
  return { filed: 0, cancelled: 0, skipped: [], failure };
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toExisting(rows: StoredFixTask[]): ExistingFixTask[] {
  const out: ExistingFixTask[] = [];
  for (const row of rows) {
    const prNumber = parseMarker(row.description);
    if (prNumber === null) continue;
    out.push({
      taskId: row.id,
      prNumber,
      status: row.status,
      notStarted: isNotStarted(row.status, row.workflowStatus),
    });
  }
  return out;
}

async function loadPullRequests(
  deps: DependencyPrJobDeps,
  repo: string,
): Promise<{ prs: DependencyPr[] } | { failure: string }> {
  let raw: unknown;
  try {
    raw = await deps.fetchPullRequests(repo);
  } catch (err) {
    return { failure: `gh failed: ${describeError(err)}` };
  }
  const parsed = parseDependencyPrList(raw);
  if (!parsed.ok) return { failure: parsed.reason };
  // A full page may be cut off; a failure in the rest would go unseen.
  if (parsed.prs.length >= PR_LIST_LIMIT) {
    return { failure: `gh returned ${parsed.prs.length} PRs, the list may be truncated` };
  }
  return { prs: parsed.prs };
}

async function cancelUnstarted(
  deps: DependencyPrJobDeps,
  ids: number[],
  skipped: DependencyPrJobResult['skipped'],
): Promise<number> {
  let cancelled = 0;
  for (const id of ids) {
    try {
      // Re-read right before the write: a task picked up since the list must stay.
      const fresh = await deps.getFixTask(id);
      if (!fresh || !isNotStarted(fresh.status, fresh.workflowStatus)) continue;
      if (!(await deps.cancelTask(id))) continue;
      cancelled += 1;
      log.info({ taskId: id }, 'Cancelled dependency PR fix task (PR no longer open)');
    } catch (err) {
      log.warn({ err, taskId: id }, 'Failed to cancel dependency PR fix task (non-fatal)');
      skipped.push({ key: `task-${id}`, reason: 'create_failed' });
    }
  }
  return cancelled;
}

/**
 * Files fix tasks for Dependabot PRs whose required checks failed for good.
 *
 * @param deps - gh, DB and gate file (tests inject fakes) / 外部依存（テストで差し替え）
 * @returns Filed and cancelled counts, skip reasons and the failure reason if any / 結果
 */
export async function runDependencyPrFixTaskJob(
  deps: DependencyPrJobDeps,
): Promise<DependencyPrJobResult> {
  let repo: string | null;
  try {
    repo = await deps.resolveRepo();
  } catch (err) {
    return fail(`repository could not be resolved: ${describeError(err)}`);
  }
  if (!repo || !REPO_NAME_RE.test(repo)) return fail('repository could not be resolved');

  let gates: { blocking: string[]; required: string[] };
  try {
    gates = await deps.loadBlockingChecks();
  } catch (err) {
    // Without the gate definition "failed" cannot be told from "optional".
    return fail(`quality gates could not be read: ${describeError(err)}`);
  }
  const loaded = await loadPullRequests(deps, repo);
  if ('failure' in loaded) return fail(loaded.failure);

  let existing: ExistingFixTask[];
  try {
    existing = toExisting(await deps.listFixTasks());
  } catch (err) {
    // A failed lookup must not look like "nothing exists" — that would refile duplicates.
    return fail(`lookup failed: ${describeError(err)}`);
  }

  const inputs = {
    prs: loaded.prs,
    blockingChecks: gates.blocking,
    requiredChecks: gates.required,
  };
  const skipped: DependencyPrJobResult['skipped'] = [];
  const cancelled = await cancelUnstarted(
    deps,
    decideDependencyPrFilings({ ...inputs, existing }).toCancel.map((t) => t.taskId),
    skipped,
  );
  // Decide again on what is stored now: a cancel that failed still holds a slot,
  // and a task filed by a concurrent run since the first read is not filed twice.
  let toFile: ReturnType<typeof decideDependencyPrFilings>['toFile'];
  try {
    const decision = decideDependencyPrFilings({
      ...inputs,
      // Cancelling was already tried: whatever is still unfinished now holds its slot.
      existing: toExisting(await deps.listFixTasks()).map((t) => ({ ...t, notStarted: false })),
    });
    toFile = decision.toFile;
    skipped.push(...decision.skipped);
  } catch (err) {
    return fail(`lookup failed: ${describeError(err)}`);
  }
  for (const s of skipped) {
    if (s.reason === 'major_update') log.info({ key: s.key }, 'Major update with failed checks');
  }
  if (toFile.length === 0) return { filed: 0, cancelled, skipped, failure: null };

  let selection: Awaited<ReturnType<typeof chooseTargetTheme>>;
  try {
    selection = await chooseTargetTheme(deps, repo);
  } catch (err) {
    return fail(`lookup failed: ${describeError(err)}`);
  }
  const { themeId, failures: themeFailures } = selection;
  if (themeFailures.length > 0) {
    log.warn({ repo, themeFailures }, 'Some themes could not be resolved');
  }
  if (themeId === null && themeFailures.length > 0) {
    // A failed theme might have been the target, so "no theme" would be a guess.
    return fail(`theme repository could not be resolved: ${describeThemeFailures(themeFailures)}`);
  }
  if (themeId === null) {
    log.info(
      { repo, failing: toFile.length },
      'No auto-run enabled theme for the repo; not filing',
    );
    return {
      filed: 0,
      cancelled,
      skipped: [...skipped, { key: '*', reason: 'no_enabled_theme' }],
      failure: null,
    };
  }

  let filed = 0;
  for (const filing of toFile) {
    try {
      await deps.createTask(buildDependencyPrTaskPayload(filing, themeId));
      filed += 1;
      log.info({ pr: filing.pr.number, themeId }, 'Filed dependency PR fix task');
    } catch (err) {
      log.warn({ err, pr: filing.pr.number }, 'Failed to file dependency PR fix task (non-fatal)');
      skipped.push({ key: `pr-${filing.pr.number}`, reason: 'create_failed' });
    }
  }
  return { filed, cancelled, skipped, failure: null, themeFailures };
}

/**
 * Scheduler entrance: returns the filed count, and throws when the run could
 * not decide so the failure reaches the logs and notifications.
 *
 * @param deps - Dependencies (default: real gh and DB) / 依存（既定は本物）
 * @returns Number of tasks filed / 起票数
 * @throws {Error} When gh, the gate file or the lookup failed / gh などの失敗時
 */
export async function runDependencyPrFixTaskJobHandler(
  deps: DependencyPrJobDeps = defaultDeps(),
): Promise<number> {
  const result = await runDependencyPrFixTaskJob(deps);
  if (result.failure) throw new Error(`dependency_pr_fix_tasks failed: ${result.failure}`);
  return result.filed;
}

export { createGhFetchPullRequests } from './dependency-pr-fix-task-deps';
