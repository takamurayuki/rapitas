/**
 * github-outage/publish-outage-judge
 *
 * Reads whether GitHub explains a failed publication, and whether a waiting one may go again
 * (task 1732). Never changes the episode. Not responsible for recording the wait (publish-wait.ts).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseOwnerRepo } from '../../github/owner-repo';

const execFileAsync = promisify(execFile);

/** Where to learn a task's repository when the gate has not seen it. */
export interface RepoHints {
  repositoryUrl?: string | null;
  cwd?: string | null;
}

const repoKey = (url: string | null | undefined): string | null => {
  const parsed = parseOwnerRepo(url);
  return parsed ? `${parsed.owner}/${parsed.repo}` : null;
};

async function suspectedHere(taskId: number, hints: RepoHints): Promise<boolean> {
  const { getOutageState, repoOfTask } = await import('./state');
  const episode = getOutageState().episode;
  if (episode?.kind !== 'suspected') return false;
  let repo = repoKey(repoOfTask(taskId)) ?? repoKey(hints.repositoryUrl);
  if (!repo && hints.cwd) {
    const remote = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
      cwd: hints.cwd,
      timeout: 10_000,
    }).catch(() => null);
    repo = repoKey(remote?.stdout.trim());
  }
  return !!repo && episode.suspectedRepos.some((url) => repoKey(url) === repo);
}

async function readStatusKind(): Promise<'outage' | 'ok' | 'unreadable'> {
  const [{ outageDeps }, { classifyStatus }] = await Promise.all([
    import('./gate'),
    import('./classify'),
  ]);
  const summary = await outageDeps()
    .fetchStatus()
    .catch(() => null);
  return classifyStatus(summary).kind;
}

/**
 * Whether GitHub explains a publication that just failed. Reads, never changes, the episode.
 *
 * @param taskId - Task whose push / PR creation failed / 失敗したタスク
 * @param hints - Repository clues / リポジトリの手がかり
 * @returns True while in an outage or suspected for this repository / 障害中か疑いなら true
 */
export async function isOutageAtFailure(taskId: number, hints: RepoHints): Promise<boolean> {
  const { getOutageState, isGithubOutageHoldActive } = await import('./state');
  if (isGithubOutageHoldActive(taskId) || (await suspectedHere(taskId, hints))) return true;
  // No episode yet: the watcher may simply not have looked since the outage began.
  if (getOutageState().episode) return false;
  return (await readStatusKind()) === 'outage';
}

/**
 * Whether a waiting task may publish again. NOTE: deliberately not the watcher's waiting list —
 * its entries are not removed for a task the guard holds, so it would never resume.
 *
 * @param taskId - Waiting task / 待っているタスク
 * @param hints - Repository clues / リポジトリの手がかり
 * @returns True only with a readable, healthy status page and no episode here / 再開してよければ true
 */
export async function mayResumePublish(taskId: number, hints: RepoHints): Promise<boolean> {
  if ((await readStatusKind()) !== 'ok') return false;
  const { getOutageState } = await import('./state');
  if (getOutageState().episode?.kind === 'outage') return false;
  return !(await suspectedHere(taskId, hints));
}
