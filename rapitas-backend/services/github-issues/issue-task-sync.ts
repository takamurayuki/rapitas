/**
 * Issue Task Sync
 *
 * Files tasks for open issues labeled `rapitas:task` and sends the weekly review list of the rest.
 * It is NOT responsible for closing issues (a merged PR with `Closes #N` does that) or for scheduling.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prisma } from '../../config/database';
import { getProjectRoot } from '../../config';
import { createLogger } from '../../config/logger';
import { createNotification } from '../communication/notification-service';
import { withThemeGoal } from '../task/task-theme-goal';
import {
  decideIssueActions,
  normalizeRepoUrl,
  type LinkedTaskState,
  type OpenIssue,
  type ReviewEntry,
} from './issue-task-decision';
import {
  buildTaskFromIssue,
  descriptionHasMarker,
  issueMarker,
  type IssueTaskSpec,
} from './issue-task-body';

const log = createLogger('issue-task-sync');
const execFileAsync = promisify(execFile);

/** A review notification newer than this blocks another one (weekly cadence). */
export const REVIEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Title tag the weekly-window lookup keys on. */
export const REVIEW_TITLE_TAG = '[issue-review]';
const GH_TIMEOUT_MS = 30_000;
/** First `gh issue list` limit, and the number of issues per task-state query. */
const GH_LIST_LIMIT = 200;

/** gh result: a failure is distinguishable from "no issues". */
export type FetchResult = { ok: true; issues: OpenIssue[] } | { ok: false; reason: string };

/** Injectable collaborators (tests swap them). */
export interface IssueTaskDeps {
  fetchIssues(): Promise<FetchResult>;
  /** Task state per issue number, read via the description marker. */
  findTaskStates(numbers: number[]): Promise<Map<number, LinkedTaskState>>;
  /** Theme to file into, or the reason there is none. */
  resolveThemeId(): Promise<{ themeId: number } | { reason: string } | { ghFailed: string }>;
  /** Create the task unless one with the marker exists; returns the new id or null. */
  createTask(spec: IssueTaskSpec, issueNumber: number, themeId: number): Promise<number | null>;
  hasRecentReview(sinceMs: number): Promise<boolean>;
  notifyReview(title: string, message: string): Promise<void>;
  now(): number;
}

/** Outcome of one cycle. */
export interface SyncResult {
  created: number[];
  reviewSent: boolean;
  /** Set when the cycle did nothing on purpose. */
  skipped?: string;
}

async function ghJson(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    cwd: getProjectRoot(),
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

/** Parsed `gh issue list` output holding every open issue; non-array output is returned as is. */
async function listOpenIssueRows(): Promise<unknown> {
  // A full page means more may exist: gh takes no cursor here, so ask again with a larger limit.
  for (let limit = GH_LIST_LIMIT; ; limit *= 2) {
    const parsed: unknown = JSON.parse(
      await ghJson([
        'issue',
        'list',
        '--state',
        'open',
        '--limit',
        String(limit),
        '--json',
        'number,title,body,labels,updatedAt',
      ]),
    );
    if (!Array.isArray(parsed) || parsed.length < limit) return parsed;
  }
}

const productionDeps: IssueTaskDeps = {
  async fetchIssues() {
    try {
      const parsed = await listOpenIssueRows();
      if (!Array.isArray(parsed)) return { ok: false, reason: 'gh output is not an array' };
      const issues = parsed.map((r: Record<string, unknown>) => ({
        number: Number(r.number),
        title: String(r.title ?? ''),
        body: String(r.body ?? ''),
        updatedAt: String(r.updatedAt ?? ''),
        labels: Array.isArray(r.labels)
          ? r.labels.map((l: { name?: unknown }) => String(l?.name ?? ''))
          : [],
      }));
      if (issues.some((i) => !Number.isInteger(i.number))) {
        return { ok: false, reason: 'gh output has an issue without a number' };
      }
      return { ok: true, issues };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  },
  async findTaskStates(numbers) {
    const states = new Map<number, LinkedTaskState>();
    if (numbers.length === 0) return states;
    const rows: { status: string; description: string | null }[] = [];
    // One OR term per issue: query in chunks so an unbounded issue count never builds one huge filter.
    for (let i = 0; i < numbers.length; i += GH_LIST_LIMIT) {
      const chunk = numbers.slice(i, i + GH_LIST_LIMIT);
      rows.push(
        ...(await prisma.task.findMany({
          where: { OR: chunk.map((n) => ({ description: { startsWith: issueMarker(n) } })) },
          select: { status: true, description: true },
        })),
      );
    }
    for (const n of numbers) {
      // Exact first-line match: a marker quoted inside some other task's body never links.
      const linked = rows.filter((r) => descriptionHasMarker(r.description, n));
      if (linked.length === 0) continue;
      // Any unfinished task keeps the issue "being handled".
      states.set(n, linked.some((r) => r.status !== 'done') ? 'open' : 'done');
    }
    return states;
  },
  async resolveThemeId() {
    let remote: string;
    try {
      remote = (await ghJson(['repo', 'view', '--json', 'url', '-q', '.url'])).trim();
    } catch (err) {
      return { ghFailed: `cannot read repo remote: ${err instanceof Error ? err.message : err}` };
    }
    const runs = await prisma.themeAutoRun.findMany({
      where: { enabled: true },
      select: { themeId: true },
    });
    if (runs.length === 0) return { reason: 'no theme has auto-run enabled' };
    const themes = await prisma.theme.findMany({
      where: { id: { in: runs.map((r) => r.themeId) }, repositoryUrl: { not: null } },
      select: { id: true, repositoryUrl: true },
      orderBy: { id: 'asc' },
    });
    const want = normalizeRepoUrl(remote);
    const hit = themes.find((t) => t.repositoryUrl && normalizeRepoUrl(t.repositoryUrl) === want);
    return hit ? { themeId: hit.id } : { reason: `no auto-run theme matches ${want}` };
  },
  async createTask(spec, issueNumber, themeId) {
    const exists = await prisma.task.findFirst({
      where: { description: { startsWith: issueMarker(issueNumber) } },
      select: { id: true },
    });
    if (exists) return null;
    const task = await prisma.task.create({
      data: await withThemeGoal(prisma, {
        title: spec.title,
        description: spec.description,
        goals: JSON.stringify(spec.goals),
        constraints: JSON.stringify(spec.constraints),
        acceptanceCriteria: JSON.stringify(spec.acceptanceCriteria),
        priority: 'medium',
        status: 'todo',
        themeId,
        autoExecutable: true,
        agentGenerated: true,
        isDeveloperMode: true,
      }),
    });
    return task.id;
  },
  async hasRecentReview(sinceMs) {
    const row = await prisma.notification.findFirst({
      where: { title: { contains: REVIEW_TITLE_TAG }, createdAt: { gt: new Date(sinceMs) } },
      select: { id: true },
    });
    return row !== null;
  },
  async notifyReview(title, message) {
    await createNotification({ type: 'system', title, message, link: '/' });
  },
  now: () => Date.now(),
};

/** Render the review list as the notification body. */
export function formatReviewMessage(list: readonly ReviewEntry[]): string {
  return list
    .map((e) => {
      const task =
        e.reason === 'done_but_open'
          ? '完了済みだが開いている'
          : e.hasTask
            ? 'タスクあり'
            : 'タスクなし';
      return `#${e.number} ${e.title} / 経過 ${e.ageDays} 日 / ${task}`;
    })
    .join('\n');
}

/**
 * Send the review list at most once per 7-day window; never sends an empty list.
 *
 * @param list - Review entries / 見直し一覧
 * @param deps - Collaborators / 依存
 * @returns True when a notification was sent / 送信したか
 */
export async function sendWeeklyReviewList(
  list: readonly ReviewEntry[],
  deps: IssueTaskDeps = productionDeps,
): Promise<boolean> {
  if (list.length === 0) return false;
  const now = deps.now();
  if (await deps.hasRecentReview(now - REVIEW_WINDOW_MS)) return false;
  await deps.notifyReview(
    `${REVIEW_TITLE_TAG} 見直し待ちの issue ${list.length} 件`,
    formatReviewMessage(list),
  );
  return true;
}

let inFlight: Promise<SyncResult> | null = null;

async function runCycle(deps: IssueTaskDeps, isCancelled: () => boolean): Promise<SyncResult> {
  const fetched = await deps.fetchIssues();
  if (!fetched.ok) {
    log.warn({ reason: fetched.reason }, 'gh failed; nothing filed, nothing notified');
    return { created: [], reviewSent: false, skipped: `gh failed: ${fetched.reason}` };
  }
  if (isCancelled()) return { created: [], reviewSent: false, skipped: 'cancelled' };
  const numbers = fetched.issues.map((i) => i.number);
  const states = await deps.findTaskStates(numbers);
  // Re-checked after every await: a stop must prevent side effects, not just new ticks.
  if (isCancelled()) return { created: [], reviewSent: false, skipped: 'cancelled' };
  const decision = decideIssueActions(fetched.issues, states, deps.now());
  const created: number[] = [];
  if (decision.toCreate.length > 0) {
    const theme = await deps.resolveThemeId();
    if ('ghFailed' in theme) {
      // gh itself failed: same as a failed issue fetch, so nothing is filed or notified.
      log.warn({ reason: theme.ghFailed }, 'gh failed; nothing filed, nothing notified');
      return { created: [], reviewSent: false, skipped: `gh failed: ${theme.ghFailed}` };
    }
    if (isCancelled()) return { created: [], reviewSent: false, skipped: 'cancelled' };
    if ('reason' in theme) {
      // A task without a theme is invisible to auto-run, so none is filed.
      log.warn({ reason: theme.reason }, 'no theme to file issue tasks into');
    } else {
      for (const issue of decision.toCreate) {
        if (isCancelled()) return { created, reviewSent: false, skipped: 'cancelled' };
        const id = await deps.createTask(buildTaskFromIssue(issue), issue.number, theme.themeId);
        if (id !== null) created.push(issue.number);
      }
    }
  }
  if (isCancelled()) return { created, reviewSent: false, skipped: 'cancelled' };
  const reviewSent = await sendWeeklyReviewList(decision.reviewList, deps);
  return { created, reviewSent };
}

/**
 * Run one cycle: file tasks for labeled issues, then send the weekly review list if due.
 * Overlapping calls share the cycle already running (no double filing).
 *
 * @param deps - Collaborators (tests) / 依存
 * @param isCancelled - True once the caller stopped; checked before every side effect / 停止済みか
 * @returns What the cycle did / 実行結果
 */
export function syncIssuesToTasks(
  deps: IssueTaskDeps = productionDeps,
  isCancelled: () => boolean = () => false,
): Promise<SyncResult> {
  if (inFlight) return inFlight;
  const run = runCycle(deps, isCancelled).finally(() => {
    inFlight = null;
  });
  inFlight = run;
  return run;
}
