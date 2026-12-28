/**
 * CI Green Keeper — filing
 *
 * Writes the concerns for a red workflow or job, summarizes the failing jobs and
 * turns a filed concern into its repair task.
 * Not responsible for deciding which runs are red — ci-green-keeper.ts does.
 */
import { createLogger } from '../../config/logger';
import { submitConcern } from '../memory/concern-backlog-service';
import { dedupContentHash } from '../memory/concern-dedup-hash';
import { jobDedupKey, type CiJob } from './ci-green-keeper-jobs';
import type { CiRunView } from './ci-green-keeper';
import {
  ADVISORY_MARK,
  buildCiRedTitle,
  CiRedDuplicateError,
  TITLE_PREFIX,
  TITLE_SUFFIX,
  workflowDedupKey,
  type CiRedTarget,
  type ThemeRef,
} from './ci-green-keeper-task';
import { concernNeedsPlanForProtectedPath } from '../memory/concern-task-spec';
import { prisma } from '../../config/database';

const log = createLogger('self-improvement:ci-green-keeper');

const NO_DETAIL = '(失敗ジョブの詳細を取得できませんでした)';

// NOTE: The identity parts live in ci-green-keeper-task.ts (the conversion needs
// them without importing this module); re-exported for existing importers.
export { buildCiRedTitle, type ThemeRef, type CiRedTarget };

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
 * @returns Concern id, null when filing failed / 懸念ID、失敗時null
 */
export async function fileWorkflowConcern(
  theme: ThemeRef,
  branch: string,
  workflow: string,
  detail: string,
): Promise<number | null> {
  try {
    const filed = await submitConcern({
      title: buildCiRedTitle(theme.name, branch, workflow),
      detail: buildRedBody(branch, workflow, detail),
      type: 'bug',
      severity: 'high',
      themeId: theme.id,
      source: 'ci_watch',
      dedupKey: workflowDedupKey(theme.id, workflow),
    });
    return filed.id;
  } catch (err) {
    log.warn({ err, themeId: theme.id, workflow }, 'concern filing failed');
    return null;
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
 * @returns Concern id, null when filing failed / 懸念ID、失敗時null
 */
export async function fileJobConcern(
  theme: ThemeRef,
  branch: string,
  workflow: string,
  job: CiJob,
  detail: string,
  location?: string,
): Promise<number | null> {
  try {
    const filed = await submitConcern({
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
    return filed.id;
  } catch (err) {
    log.warn({ err, themeId: theme.id, workflow, job: job.name }, 'job concern filing failed');
    return null;
  }
}

/**
 * Turn a filed CI-red concern into its repair task right away, outside the
 * backlog refill's cap. Only an open concern is converted. Never throws: an
 * open concern is retried by the next watch pass.
 *
 * @param concernId - Concern just filed or reused / 起票した懸念ID
 * @param run - Workflow and creation time of the red run / 赤runのワークフローと作成時刻
 */
export async function createCiRedTask(
  concernId: number,
  run: { workflow: string; runCreatedAt?: string },
): Promise<void> {
  try {
    // Loaded on demand: tests of other importers replace these modules partially.
    const { retireIfRejected } = await import('../workflow/auto-run/concern-promotion-guard');
    if (await retireIfRejected(concernId)) return;
    const { getConcern, convertConcernToTask } = await import('../memory/concern-backlog-service');
    const concern = await getConcern(concernId);
    if (concern?.status !== 'open') return;
    const taskId = await convertConcernToTask(concernId, undefined, {
      workflow: run.workflow,
      observedAt: run.runCreatedAt ? new Date(run.runCreatedAt) : undefined,
    });
    if (!taskId) return;
    const { markAutoCreated, recordFiling } =
      await import('../workflow/auto-run/backlog-promoter-idea');
    await markAutoCreated(taskId);
    // Lightweight mode has no plan, and a protected-path fix needs one.
    if (concernNeedsPlanForProtectedPath(concern)) {
      await prisma.task.update({
        where: { id: taskId },
        data: { workflowMode: 'standard', workflowModeOverride: true },
      });
    }
    await recordFiling({
      taskId,
      source: 'concern',
      sourceId: concernId,
      title: concern.title,
      basis: '本線の CI が赤',
      expectation: '対象のワークフローが緑に戻る',
    });
    log.info({ concernId, taskId, workflow: run.workflow }, 'CI repair task created');
  } catch (err) {
    if (err instanceof CiRedDuplicateError) {
      log.info({ concernId, taskId: err.taskId, reason: err.reason }, 'CI repair task not created');
      return;
    }
    log.warn({ err, concernId }, 'CI repair task creation failed');
  }
}
