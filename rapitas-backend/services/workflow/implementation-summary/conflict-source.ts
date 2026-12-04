/**
 * conflict-source
 *
 * What a conflict-resolution task did on the other pull request: the commits
 * made while its implementer ran, and the files they resolved. All I/O is
 * injected. It does not prove that those commits came from this task.
 */
import type { ImplementerRuns } from './implementer-run';
import type { PrCommit } from './conflict-git';
import type { PullRequestRef } from './pull-request-source';
import type { ChangedFile } from './worktree-changes';

/** I/O the conflict view needs. */
export interface ConflictIo {
  /** The other PR's number, or null when the task resolves no conflict. / 相手のPR番号 */
  conflictPrNumber: (taskId: number) => Promise<number | null>;
  findPullRequest: (taskId: number, prNumber: number) => Promise<PullRequestRef | null>;
  readCommits: (pr: PullRequestRef) => Promise<PrCommit[]>;
  workingDirectory: (taskId: number) => Promise<string | null>;
  hasCommit: (cwd: string, sha: string) => Promise<boolean>;
  readFiles: (cwd: string, sha: string, isMerge: boolean) => Promise<ChangedFile[]>;
}

/** The conflict section of the implementation summary. */
export interface ConflictView {
  prNumber: number;
  /** Null when no PR row can be identified: no URL is guessed. / PR行が無ければ null */
  pullRequest: { number: number; url: string } | null;
  status: 'found' | 'not_found' | 'unreadable';
  commits: PrCommit[];
  files: ChangedFile[];
  filesError: 'objects_missing' | 'remerge_failed' | null;
}

const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);

/** One entry per path; the first status stays unless a later commit deletes the file. */
function mergeByPath(files: ChangedFile[]): ChangedFile[] {
  const byPath = new Map<string, ChangedFile>();
  for (const file of files) {
    const seen = byPath.get(file.path);
    byPath.set(
      file.path,
      seen
        ? {
            path: file.path,
            status: file.status === 'deleted' ? 'deleted' : seen.status,
            additions: sum(seen.additions, file.additions),
            deletions: sum(seen.deletions, file.deletions),
          }
        : file,
    );
  }
  return [...byPath.values()];
}

async function readResolvedFiles(
  taskId: number,
  commits: PrCommit[],
  io: ConflictIo,
): Promise<Pick<ConflictView, 'files' | 'filesError'>> {
  try {
    const cwd = await io.workingDirectory(taskId);
    if (!cwd) return { files: [], filesError: 'remerge_failed' };
    const files: ChangedFile[] = [];
    for (const commit of commits) {
      // A partial list would read as the whole resolution, so none is returned.
      if (!(await io.hasCommit(cwd, commit.sha))) {
        return { files: [], filesError: 'objects_missing' };
      }
      files.push(...(await io.readFiles(cwd, commit.sha, commit.isMerge)));
    }
    return { files: mergeByPath(files), filesError: null };
  } catch {
    return { files: [], filesError: 'remerge_failed' };
  }
}

/**
 * Read what a conflict-resolution task pushed to the other pull request.
 *
 * @param taskId - Task id. / タスクID
 * @param runs - Implementer runs, or null when they could not be read. / 実装の実行
 * @param io - Database, gh and git reads. / 読み取り関数
 * @param onPartial - Receives what to answer if the caller stops waiting. / 時間切れ時の代替
 * @returns The view, or null for a task that resolves no conflict. / 解消の表示内容
 * @throws {Error} Only when the task cannot be classified. / 対象判定に失敗した場合
 */
export async function readConflictWork(
  taskId: number,
  runs: ImplementerRuns | null,
  io: ConflictIo,
  onPartial: (view: ConflictView) => void = () => {},
): Promise<ConflictView | null> {
  const prNumber = await io.conflictPrNumber(taskId);
  if (prNumber === null) return null;

  const view: ConflictView = {
    prNumber,
    pullRequest: null,
    status: 'unreadable',
    commits: [],
    files: [],
    filesError: null,
  };
  onPartial(view);
  const pr = await io.findPullRequest(taskId, prNumber).catch(() => null);
  if (!pr) return view;
  const linked = { ...view, pullRequest: { number: pr.number, url: pr.url } };
  onPartial(linked);

  if (!runs || (runs.ran === null && runs.windows.length === 0)) return linked;
  if (runs.windows.length === 0) return { ...linked, status: 'not_found' };

  let all: PrCommit[];
  try {
    all = await io.readCommits(pr);
  } catch {
    return linked;
  }
  const commits = all.filter((commit) => {
    const time = Date.parse(commit.committedAt);
    return runs.windows.some((w) => time >= w.start.getTime() && time <= w.end.getTime());
  });
  if (commits.length === 0) return { ...linked, status: 'not_found' };

  const found: ConflictView = { ...linked, status: 'found', commits };
  // The commits are already worth showing if reading their files runs out of time.
  onPartial({ ...found, filesError: 'remerge_failed' });
  return { ...found, ...(await readResolvedFiles(taskId, commits, io)) };
}
