/**
 * pull-request-source
 *
 * The pull-request side of the implementation summary: which PR belongs to the
 * task, its changed files, commits and CI state. Read-only; not responsible
 * for linking or syncing PR rows.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { resolveIntegrationIdForTask } from '../../github/pr-lookup';
import { makeOwnerRepoString } from '../../github/owner-repo';
import {
  ghPath,
  evaluateAutoMergeChecks,
  type CheckState,
  type PrCheck,
} from '../auto-merge-checks';
import type { ChangedFile, ChangedFileStatus, CommitEntry } from './worktree-changes';

const execFileAsync = promisify(execFile);

// NOTE: runGhCommand allows 120s, beyond Bun's idleTimeout of 30s for the request.
const GH_TIMEOUT_MS = 10_000;
const CI_TIMEOUT_MS = 10_000;

/** The task's pull request, in any state. */
export interface PullRequestRef {
  number: number;
  url: string;
  state: string;
  headBranch: string;
  /** `owner/name`, or null when the integration is unknown. / リポジトリ */
  repo: string | null;
}

/** CI state, matching the task-detail CI badge. */
export type CiStatus = CheckState | 'no_checks';

/** Runs gh with the given arguments and returns stdout. */
export type GhRunner = (args: string[]) => Promise<string>;

/** What CI judging needs, injectable for tests. */
export interface CiDeps {
  workingDirectory: (taskId: number) => Promise<string | null>;
  blocking: () => Set<string> | null;
  readChecks: (cwd: string, prNumber: number) => Promise<PrCheck[] | null>;
  /** Required checks of the PR's own repository; defaults to gh. / リポジトリの必須の検査 */
  readRequired?: (cwd: string, prNumber: number) => Promise<string[] | null>;
}

const runGh: GhRunner = async (args) => {
  // ghPath() is quoted for shell use; execFile takes the bare path.
  const { stdout } = await execFileAsync(ghPath().replace(/"/g, ''), args, {
    encoding: 'utf8',
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
};

const SELECT = {
  prNumber: true,
  url: true,
  state: true,
  headBranch: true,
  integration: { select: { ownerName: true, repositoryName: true } },
} as const;

/**
 * Find the task's PR by its link, then by number within the task's repository.
 *
 * @param taskId - Task id. / タスクID
 * @param db - Prisma client. / Prismaクライアント
 * @param resolveIntegration - Repository resolver. / リポジトリ解決
 * @returns The PR, or null when none can be identified safely. / PR情報
 */
export async function findTaskPullRequest(
  taskId: number,
  db: InstanceType<typeof PrismaClient>,
  resolveIntegration: (id: number) => Promise<number | null> = (id) =>
    resolveIntegrationIdForTask(db, id),
): Promise<PullRequestRef | null> {
  let row = await db.gitHubPullRequest.findFirst({
    where: { linkedTaskId: taskId },
    orderBy: { createdAt: 'desc' },
    select: SELECT,
  });
  if (!row) {
    const task = await db.task.findUnique({
      where: { id: taskId },
      select: { githubPrId: true },
    });
    if (task?.githubPrId == null) return null;
    // PR numbers repeat across repositories: without the integration, give up.
    const integrationId = await resolveIntegration(taskId);
    if (integrationId == null) return null;
    row = await db.gitHubPullRequest.findFirst({
      where: { integrationId, prNumber: task.githubPrId },
      select: SELECT,
    });
  }
  if (!row) return null;
  return {
    number: row.prNumber,
    url: row.url,
    state: row.state,
    headBranch: row.headBranch,
    repo: row.integration
      ? makeOwnerRepoString(row.integration.ownerName, row.integration.repositoryName)
      : null,
  };
}

function requireRepo(pr: PullRequestRef): string {
  if (!pr.repo) throw new Error('unknown repository for the pull request');
  return pr.repo;
}

function jsonLines<T>(output: string): T[] {
  return output
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as T);
}

const PR_STATUS: Record<string, ChangedFileStatus> = {
  added: 'added',
  copied: 'added',
  removed: 'deleted',
  renamed: 'renamed',
};

/**
 * All files a PR changes. Paginated: GitHub returns 30 per page by default.
 *
 * @param pr - Pull request. / PR
 * @param gh - gh runner. / gh実行関数
 * @returns Changed files. / 変更ファイル
 * @throws {Error} When the repository is unknown or gh fails. / 取得失敗
 */
export async function readPullRequestFiles(
  pr: PullRequestRef,
  gh: GhRunner = runGh,
): Promise<ChangedFile[]> {
  const output = await gh([
    'api',
    '--paginate',
    `repos/${requireRepo(pr)}/pulls/${pr.number}/files?per_page=100`,
    '--jq',
    // One object per line, so concatenated pages need no array merging.
    '.[] | {filename, status, additions, deletions} | @json',
  ]);
  return jsonLines<{ filename: string; status: string; additions?: number; deletions?: number }>(
    output,
  ).map((f) => ({
    path: f.filename,
    status: PR_STATUS[f.status] ?? 'modified',
    additions: f.additions ?? null,
    deletions: f.deletions ?? null,
  }));
}

/**
 * Commits on a PR.
 *
 * @param pr - Pull request. / PR
 * @param gh - gh runner. / gh実行関数
 * @returns Commits, oldest first. / コミット一覧
 * @throws {Error} When the repository is unknown or gh fails. / 取得失敗
 */
export async function readPullRequestCommits(
  pr: PullRequestRef,
  gh: GhRunner = runGh,
): Promise<CommitEntry[]> {
  const output = await gh([
    'pr',
    'view',
    String(pr.number),
    '--repo',
    requireRepo(pr),
    '--json',
    'commits',
    '--jq',
    '.commits[] | {oid, messageHeadline} | @json',
  ]);
  return jsonLines<{ oid: string; messageHeadline: string }>(output).map((c) => ({
    sha: c.oid,
    subject: c.messageHeadline,
  }));
}

/**
 * CI state of a PR, judged the same way as the CI badge.
 *
 * @param taskId - Task id. / タスクID
 * @param prNumber - PR number. / PR番号
 * @param deps - Directory, gate list and check reader. / 依存
 * @param timeoutMs - Deadline before answering `unknown`. / 時間上限
 * @returns CI state. / CIの状態
 */
export async function readPullRequestCiStatus(
  taskId: number,
  prNumber: number,
  deps: CiDeps,
  timeoutMs = CI_TIMEOUT_MS,
): Promise<CiStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const judge = async (): Promise<CiStatus> => {
    const cwd = await deps.workingDirectory(taskId);
    if (!cwd) return 'unknown';
    const checks = await deps.readChecks(cwd, prNumber);
    if (checks === null) return 'unknown';
    if (checks.length === 0) return 'no_checks';
    const { resolveGatingNames } = await import('../auto-merge/project-checks');
    const gating = await resolveGatingNames(
      { cwd, prNumber },
      checks,
      deps.blocking(),
      deps.readRequired,
    );
    return gating ? evaluateAutoMergeChecks(checks, gating) : 'unknown';
  };
  const deadline = new Promise<CiStatus>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), timeoutMs);
  });
  try {
    return await Promise.race([judge(), deadline]);
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}
