/**
 * Issue Task Decision
 *
 * Pure decision of which open GitHub issues become tasks and which go on the weekly review list.
 * It is NOT responsible for calling gh, reading the DB, or sending notifications.
 */

/** Label that opts an open issue into task creation. */
export const TASK_LABEL = 'rapitas:task';
/** Label owned by a separate path (scripts/security/alert-backlog-watch.cjs); never handled here. */
export const SECURITY_BACKLOG_LABEL = 'security-backlog';
/** An unlabeled issue untouched for this long goes on the weekly review list. */
export const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/** An open issue as read from `gh issue list`. */
export interface OpenIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  /** ISO-8601 timestamp of the last update. */
  updatedAt: string;
}

/** State of the task tied to an issue; an absent entry means no task exists. */
export type LinkedTaskState = 'open' | 'done';

/** Why an issue is on the review list. */
export type ReviewReason = 'done_but_open' | 'stale_unlabeled';

/** One row of the weekly review list. */
export interface ReviewEntry {
  number: number;
  title: string;
  ageDays: number;
  hasTask: boolean;
  reason: ReviewReason;
}

/** Output of {@link decideIssueActions}. */
export interface IssueDecision {
  toCreate: OpenIssue[];
  reviewList: ReviewEntry[];
}

/**
 * Decide which issues to file as tasks and which to list for review.
 *
 * @param issues - Open issues / 開いている issue
 * @param taskStates - Task state by issue number; absent = no task / issue 番号ごとのタスク状態
 * @param nowMs - Current time in ms / 現在時刻
 * @returns Issues to create and the review list / 起票対象と見直し一覧
 */
export function decideIssueActions(
  issues: readonly OpenIssue[],
  taskStates: ReadonlyMap<number, LinkedTaskState>,
  nowMs: number,
): IssueDecision {
  const toCreate: OpenIssue[] = [];
  const reviewList: ReviewEntry[] = [];
  for (const issue of issues) {
    // Exact string match: gh returns the label names verbatim.
    if (issue.labels.includes(SECURITY_BACKLOG_LABEL)) continue;
    const state = taskStates.get(issue.number);
    const updated = Date.parse(issue.updatedAt);
    const age = Number.isFinite(updated) ? nowMs - updated : NaN;
    const ageDays = Number.isFinite(age) ? Math.floor(age / 86_400_000) : 0;
    if (issue.labels.includes(TASK_LABEL)) {
      if (state === undefined) toCreate.push(issue);
      else if (state === 'done') {
        reviewList.push({
          number: issue.number,
          title: issue.title,
          ageDays,
          hasTask: true,
          reason: 'done_but_open',
        });
      }
      continue;
    }
    // An unparseable updatedAt is never counted stale: better silent than a false alarm.
    if (Number.isFinite(age) && age >= STALE_AFTER_MS) {
      reviewList.push({
        number: issue.number,
        title: issue.title,
        ageDays,
        hasTask: state !== undefined,
        reason: 'stale_unlabeled',
      });
    }
  }
  return { toCreate, reviewList };
}

/**
 * Normalize a git remote / repository URL so two spellings of one repo compare equal.
 *
 * @param url - https, ssh, or scp-style URL / リポジトリ URL
 * @returns `host/owner/repo` in lower case / 正規化した文字列
 */
export function normalizeRepoUrl(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, '')
    .replace(/^[^@/]+@/, '')
    .replace(/^([^/:]+):(?!\d+\/)/, '$1/')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}
