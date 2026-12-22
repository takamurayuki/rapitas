/**
 * CI Green Keeper — filing
 *
 * Writes the concerns for a red workflow or job and summarizes the failing jobs.
 * Not responsible for deciding which runs are red — ci-green-keeper.ts does.
 */
import { createLogger } from '../../config/logger';
import { submitConcern } from '../memory/concern-backlog-service';
import { dedupContentHash } from '../memory/concern-dedup-hash';
import { jobDedupKey, type CiJob } from './ci-green-keeper-jobs';
import type { CiRunView } from './ci-green-keeper';

const log = createLogger('self-improvement:ci-green-keeper');

const NO_DETAIL = '(失敗ジョブの詳細を取得できませんでした)';

/** The theme a concern is filed under. */
export type ThemeRef = { id: number; name: string };

const TITLE_PREFIX = '[CI赤] ';
const TITLE_SUFFIX = ' が失敗しています';
const ADVISORY_MARK = ' (advisory)';

/**
 * Title of a red-CI concern. {@link parseCiRedTitle} reads it back, so change both together.
 *
 * @param themeName - Theme name / テーマ名
 * @param branch - Mainline branch / 本線ブランチ
 * @param workflow - Workflow name / ワークフロー名
 * @param jobName - Set for an advisory job / advisoryジョブの場合のみ
 * @returns Concern title / 題名
 */
export function buildCiRedTitle(
  themeName: string,
  branch: string,
  workflow: string,
  jobName?: string,
): string {
  const target = jobName === undefined ? workflow : `${workflow} / ${jobName}${ADVISORY_MARK}`;
  return `${TITLE_PREFIX}${themeName}/${branch}: ${target}${TITLE_SUFFIX}`;
}

/** What a red-CI concern watches; jobName is null for a workflow concern. */
export interface CiRedTarget {
  branch: string;
  workflow: string;
  jobName: string | null;
}

/** Stable per theme+workflow: a red that persists across runs stays one concern. */
function workflowDedupKey(themeId: number, workflow: string): string {
  return `ci-red:${themeId}:${workflow}`;
}

/**
 * Branch, workflow and job of a concern titled by {@link buildCiRedTitle}.
 *
 * Workflow and job names may themselves contain ' / ', so the title alone is
 * ambiguous: every reading of it is tried against the dedupKey the concern was
 * filed under, and only that one is returned.
 *
 * @param title - Concern title / 題名
 * @param theme - Theme the concern belongs to / テーマ
 * @param dedupHash - contentHash of the stored concern / 保存済み懸念のcontentHash
 * @returns The filed target, or null when no reading matches / 一致が無ければnull
 */
export function parseCiRedTitle(
  title: string,
  theme: ThemeRef,
  dedupHash: string | null,
): CiRedTarget | null {
  const prefix = `${TITLE_PREFIX}${theme.name}/`;
  if (!title.startsWith(prefix) || !title.endsWith(TITLE_SUFFIX)) return null;
  const rest = title.slice(prefix.length, -TITLE_SUFFIX.length);
  // A git branch name cannot contain ':', so the first ': ' ends it.
  const colon = rest.indexOf(': ');
  if (colon <= 0) return null;
  const branch = rest.slice(0, colon);
  const target = rest.slice(colon + 2);
  const matches = (key: string) => dedupContentHash(key) === dedupHash;
  if (matches(workflowDedupKey(theme.id, target))) {
    return { branch, workflow: target, jobName: null };
  }
  if (!target.endsWith(ADVISORY_MARK)) return null;
  const job = target.slice(0, -ADVISORY_MARK.length);
  for (let at = job.indexOf(' / '); at >= 0; at = job.indexOf(' / ', at + 1)) {
    const workflow = job.slice(0, at);
    const jobName = job.slice(at + 3);
    if (matches(jobDedupKey(theme.id, workflow, jobName))) return { branch, workflow, jobName };
  }
  return null;
}

/**
 * Names of a job's failed or timed-out steps.
 *
 * @param job - CI job / ジョブ
 * @returns Step names / ステップ名
 */
export function failedStepNames(job: CiJob): string[] {
  return (job.steps ?? [])
    .filter((s) => s.conclusion === 'failure' || s.conclusion === 'timed_out')
    .map((s) => s.name)
    .filter((n): n is string => !!n);
}

/**
 * Summarize failing jobs and steps with the run URL.
 *
 * @param view - Run view, null when unavailable / run情報
 * @param jobs - Failing jobs / 失敗ジョブ
 * @returns Markdown lines / 本文の断片
 */
export function describeJobs(view: CiRunView | null, jobs: CiJob[] | null): string {
  if (!view || !jobs) return NO_DETAIL;
  const lines: string[] = [];
  for (const job of jobs) {
    const steps = failedStepNames(job).join(' / ');
    lines.push(`- ジョブ「${job.name}」${steps ? ` — 失敗ステップ: ${steps}` : ''}`);
  }
  if (view.url) lines.push(`\n実行ログ: ${view.url}`);
  return lines.join('\n') || NO_DETAIL;
}

/**
 * Body of a concern about a red run.
 *
 * @param branch - Mainline branch / 本線ブランチ
 * @param workflow - Workflow name / ワークフロー名
 * @param detail - Output of {@link describeJobs} / 失敗内容
 * @returns Markdown body / 本文
 */
export function buildRedBody(branch: string, workflow: string, detail: string): string {
  return (
    `本線ブランチ \`${branch}\` の最新の「${workflow}」実行が失敗しています。` +
    `CI が赤のままだと全ての品質信号が死ぬため、緑に戻すことを最優先で対応してください。

` +
    `失敗内容:
${detail}

` +
    `対応の型: 失敗ステップをローカルで再現 → 修正 → 同一チェックをローカルで緑化 → push で CI 再実行を確認。`
  );
}

/**
 * File the workflow-level concern.
 *
 * @param theme - Owning theme / テーマ
 * @param branch - Mainline branch / 本線ブランチ
 * @param workflow - Workflow name / ワークフロー名
 * @param detail - Output of {@link describeJobs} / 失敗内容
 * @returns False when filing threw / 失敗時false
 */
export async function fileWorkflowConcern(
  theme: ThemeRef,
  branch: string,
  workflow: string,
  detail: string,
): Promise<boolean> {
  try {
    await submitConcern({
      title: buildCiRedTitle(theme.name, branch, workflow),
      detail: buildRedBody(branch, workflow, detail),
      type: 'bug',
      severity: 'high',
      themeId: theme.id,
      source: 'ci_watch',
      dedupKey: workflowDedupKey(theme.id, workflow),
    });
    return true;
  } catch (err) {
    log.warn({ err, themeId: theme.id, workflow }, 'concern filing failed');
    return false;
  }
}

/**
 * File the concern of one advisory job.
 *
 * @param theme - Owning theme / テーマ
 * @param branch - Mainline branch / 本線ブランチ
 * @param workflow - Workflow name / ワークフロー名
 * @param job - Red job / 失敗ジョブ
 * @param detail - Concern body / 本文
 * @param location - Location that selects the task spec / タスク仕様を選ぶ場所
 * @returns False when filing threw / 失敗時false
 */
export async function fileJobConcern(
  theme: ThemeRef,
  branch: string,
  workflow: string,
  job: CiJob,
  detail: string,
  location?: string,
): Promise<boolean> {
  try {
    await submitConcern({
      title: buildCiRedTitle(theme.name, branch, workflow, String(job.name)),
      detail,
      location,
      type: 'bug',
      severity: 'high',
      themeId: theme.id,
      source: 'ci_watch',
      // Theme+workflow+job, never the run id: a persisting red stays ONE concern.
      dedupKey: jobDedupKey(theme.id, workflow, job.name ?? ''),
    });
    return true;
  } catch (err) {
    log.warn({ err, themeId: theme.id, workflow, job: job.name }, 'job concern filing failed');
    return false;
  }
}
