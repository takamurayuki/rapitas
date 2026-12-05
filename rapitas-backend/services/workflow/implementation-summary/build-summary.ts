/**
 * build-summary
 *
 * Chooses where the implementation summary is read from (live worktree, then
 * pull request, then recorded commits) and assembles it. All I/O is injected;
 * the real wiring is in index.ts.
 */
import { homedir, tmpdir } from 'node:os';
import {
  BaseNotFoundError,
  type ChangedFile,
  type CommitEntry,
  type WorktreeChanges,
} from './worktree-changes';
import { correspondPlan, type PlanCorrespondence } from './plan-correspondence';
import type { ConflictView } from './conflict-source';
import type { ImplementerRuns } from './implementer-run';
import type { CiStatus, PullRequestRef } from './pull-request-source';
import { buildVerificationView, redactPaths, type VerificationView } from './verification-view';
import type { ContentSnapshot, CurrentContent } from './verification-view/content-snapshot';
import type { VerificationJobRecord } from '../verification-job-store';

/** I/O the summary needs. */
export interface SummaryDeps {
  findWorktree: (
    taskId: number,
  ) => Promise<{ worktreePath: string | null; branchName: string | null } | null>;
  isWorktreeRoot: (path: string) => Promise<boolean>;
  preferredBaseBranch: (taskId: number) => Promise<string | null>;
  readWorktree: (path: string, preferredBaseBranch: string | null) => Promise<WorktreeChanges>;
  readPlan: (taskId: number) => Promise<string | null>;
  hashContent: (worktreePath: string, paths: string[]) => Promise<ContentSnapshot>;
  findPullRequest: (taskId: number) => Promise<PullRequestRef | null>;
  readPrFiles: (pr: PullRequestRef) => Promise<ChangedFile[]>;
  readPrCommits: (pr: PullRequestRef) => Promise<CommitEntry[]>;
  readCiStatus: (taskId: number, pr: PullRequestRef) => Promise<CiStatus>;
  latestJob: (taskId: number) => Promise<VerificationJobRecord | null>;
  recordedCommits: (taskId: number) => Promise<CommitEntry[]>;
  implementerRuns: (taskId: number) => Promise<ImplementerRuns>;
  /** `onPartial` receives what to answer when the deadline passes. / 時間切れ時の代替 */
  conflictWork: (
    taskId: number,
    runs: ImplementerRuns | null,
    onPartial: (view: ConflictView) => void,
  ) => Promise<ConflictView | null>;
  /** Deadline per section; below Bun's 30s request timeout. / 区分ごとの締め切り */
  sectionTimeoutMs?: number;
}

/** Response body of GET /workflow/tasks/:taskId/implementation (without `success`). */
export interface ImplementationSummary {
  taskId: number;
  files: {
    source: 'worktree' | 'pull_request' | 'none';
    items: ChangedFile[];
    error: string | null;
  };
  plan: PlanCorrespondence;
  commits: {
    source: 'worktree' | 'pull_request' | 'record' | 'none';
    items: CommitEntry[];
    error: string | null;
  };
  branch: string | null;
  pullRequest: { number: number; url: string; state: string; ciStatus: CiStatus } | null;
  verification: VerificationView | null;
  /** Whether an implementer ever ran; null when unreadable. / 実装が走ったか */
  implementerRan: boolean | null;
  /** Null unless the task resolves another PR's conflict. / 競合解消タスクのみ */
  conflict: ConflictView | null;
}

const SECTION_TIMEOUT_MS = 20_000;

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Assemble the implementation summary of a task. A failing source is reported
 * in its own `error` field and never fails the whole summary.
 *
 * @param taskId - Task id. / タスクID
 * @param deps - I/O functions. / 依存する読み取り関数
 * @returns The summary. / 実装の要約
 */
export async function buildImplementationSummary(
  taskId: number,
  deps: SummaryDeps,
): Promise<ImplementationSummary> {
  const sectionMs = deps.sectionTimeoutMs ?? SECTION_TIMEOUT_MS;
  // Half each for the worktree read and the PR fallback that may follow it.
  const stepMs = sectionMs / 2;
  // 取得元の解決やフォールバックでも締め切りを延ばさない。
  const deadlineAt = performance.now() + sectionMs;
  const bounded = async <T>(work: () => Promise<T>, ms = stepMs): Promise<T> => {
    const remaining = deadlineAt - performance.now();
    if (remaining <= 0) throw new Error('timeout');
    return withDeadline(work(), Math.min(ms, remaining));
  };

  const sessionPromise = bounded(() => deps.findWorktree(taskId)).catch(() => null);
  const prPromise = bounded(() => deps.findPullRequest(taskId)).then(
    (pr) => ({ pr, failed: false }),
    () => ({ pr: null, failed: true }),
  );

  const readLiveWorktree = async (): Promise<{
    changes: WorktreeChanges | null;
    error: string | null;
  }> => {
    const path = (await sessionPromise)?.worktreePath;
    if (!path) return { changes: null, error: null };
    try {
      return await bounded(async () => {
        // A deleted worktree leaves a directory where git reads the PARENT checkout.
        if (!(await deps.isWorktreeRoot(path))) return { changes: null, error: null };
        const base = await deps.preferredBaseBranch(taskId).catch(() => null);
        const changes = await deps.readWorktree(path, base);
        // Re-checked: cleanup may have removed it while git was reading.
        const stillThere = await deps.isWorktreeRoot(path);
        return { changes: stillThere ? changes : null, error: null };
      });
    } catch (err) {
      const error = err instanceof BaseNotFoundError ? 'base_not_found' : 'worktree_failed';
      return { changes: null, error };
    }
  };

  const readChanges = async () => {
    const { changes, error } = await readLiveWorktree();
    if (changes) {
      return {
        files: { source: 'worktree' as const, items: changes.files, error: null },
        commits: { source: 'worktree' as const, items: changes.commits, error: null },
        changes,
        known: true,
      };
    }
    const { pr, failed } = await prPromise;
    if (pr) {
      const [files, commits] = await Promise.allSettled([
        bounded(() => deps.readPrFiles(pr)),
        bounded(() => deps.readPrCommits(pr)),
      ]);
      const filesFailed = files.status === 'rejected';
      return {
        files: {
          source: 'pull_request' as const,
          items: files.status === 'fulfilled' ? files.value : [],
          error: filesFailed ? 'pull_request_failed' : error,
        },
        commits: {
          source: 'pull_request' as const,
          items: commits.status === 'fulfilled' ? commits.value : [],
          error: commits.status === 'rejected' ? 'pull_request_failed' : null,
        },
        changes: null,
        known: !filesFailed,
      };
    }
    const recorded = await bounded(() => deps.recordedCommits(taskId)).catch(() => null);
    return {
      files: {
        source: 'none' as const,
        items: [],
        error: error ?? (failed ? 'pull_request_failed' : null),
      },
      commits: {
        source: recorded?.length ? ('record' as const) : ('none' as const),
        items: recorded ?? [],
        error: recorded === null ? 'record_failed' : null,
      },
      changes: null,
      known: false,
    };
  };

  const readPr = async (): Promise<ImplementationSummary['pullRequest']> => {
    const { pr } = await prPromise;
    if (!pr) return null;
    const ciStatus = await bounded(() => deps.readCiStatus(taskId, pr), sectionMs).catch(
      () => 'unknown' as const,
    );
    return { number: pr.number, url: pr.url, state: pr.state, ciStatus };
  };

  const runsPromise = bounded(() => deps.implementerRuns(taskId)).catch(() => null);
  const readConflict = async (): Promise<ConflictView | null> => {
    const runs = await runsPromise;
    let partial: ConflictView | null = null;
    return bounded(
      () =>
        deps.conflictWork(taskId, runs, (view) => {
          partial = view;
        }),
      sectionMs,
    ).catch(() => partial);
  };

  const changesPromise = readChanges();
  const jobPromise = bounded(() => deps.latestJob(taskId), sectionMs).catch(() => null);
  // Only a live worktree can be compared with the job's content record.
  const readCurrentContent = async (): Promise<CurrentContent | null> => {
    const [{ changes }, job] = await Promise.all([changesPromise, jobPromise]);
    const path = (await sessionPromise)?.worktreePath;
    const recorded = job?.contentSnapshot;
    if (!recorded || !changes || !path) return null;
    return bounded(async () => {
      const hashes = await deps.hashContent(path, Object.keys(recorded));
      // A worktree removed meanwhile would read every file as deleted.
      if (!(await deps.isWorktreeRoot(path))) return null;
      return { changedPaths: changes.files.map((f) => f.path), hashes };
    }).catch(() => null);
  };

  const [read, pullRequest, job, plan, conflict, currentContent] = await Promise.all([
    changesPromise,
    readPr(),
    jobPromise,
    bounded(() => deps.readPlan(taskId)).then(
      (content) => ({ content, failed: false }),
      () => ({ content: null, failed: true }),
    ),
    readConflict(),
    readCurrentContent(),
  ]);
  const session = await sessionPromise;
  const { pr } = await prPromise;
  const worktreePaths = session?.worktreePath ? [session.worktreePath] : [];
  const roots = {
    worktreePaths: job?.worktreePath ? [...worktreePaths, job.worktreePath] : worktreePaths,
    homeDirs: [homedir()],
    tmpDirs: [tmpdir()],
  };
  const redactSubjects = <T extends CommitEntry>(items: T[]): T[] =>
    items.map((c) => ({ ...c, subject: redactPaths(c.subject, roots) }));
  const changed = read.known && !plan.failed ? read.files.items.map((f) => f.path) : null;

  return {
    taskId,
    files: read.files,
    plan: correspondPlan(plan.content, changed),
    commits: { ...read.commits, items: redactSubjects(read.commits.items) },
    branch: read.changes?.branch ?? session?.branchName ?? pr?.headBranch ?? null,
    pullRequest,
    verification: buildVerificationView(job, {
      currentHead: read.changes?.head ?? null,
      currentContent,
      worktreePaths,
    }),
    implementerRan: (await runsPromise)?.ran ?? null,
    conflict: conflict && { ...conflict, commits: redactSubjects(conflict.commits) },
  };
}
