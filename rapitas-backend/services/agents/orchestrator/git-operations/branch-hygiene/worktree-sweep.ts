/**
 * WorktreeSweep
 *
 * Removes worktrees nobody is using any more, whoever made them: the ones
 * people, Codex and Claude Code sub-agents leave under `.worktrees/` and
 * `.claude/worktrees/`, and the temp-dir ratchet worktrees a crash leaves
 * behind. Task worktrees (`.worktrees/task-<id>-…`) stay with the
 * session-based cleanup in worktree-cleanup.ts; branches stay with
 * local-branch-prune.ts, which can delete them once their worktree is gone.
 *
 * A worktree is removed only when ALL of these hold — anything unknown keeps it:
 * - it is in a managed place (above) and is not the main checkout;
 * - it is not locked (Claude Code locks the worktree of a running agent), or the
 *   lock is the `initializing` one an interrupted `git worktree add` left on a
 *   detached HEAD (see stale-init-lock.ts), whose files are then compared with the
 *   commit itself (interrupted-content.ts), because it has no index to compare with;
 * - it has been idle for `idleMs` (HEAD commit, index and directory all older);
 * - `git status` shows nothing — no modified, staged or untracked file;
 * - its HEAD is preserved per work-preserved.ts (on origin/develop or main, or
 *   the head of a merged/closed PR from its branch).
 *
 * Links inside it (the node_modules / Prisma junctions setup-worktree.cjs
 * makes into the main checkout) are unlinked first and never followed: a
 * recursive delete through a junction empties the main checkout's
 * node_modules. If any link is left, the worktree is kept.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../../../../../config/logger';
import { ensureOriginFetched } from '../../../../scheduling/origin-fetch/origin-fetch-owner';
import {
  confirmRemoteTips,
  isWorkPreserved,
  type GitRunner,
  type PullRequestLookup,
} from './work-preserved';
import {
  hasUncommittedWork,
  isInterruptedInitLock,
  parseWorktrees,
  type WorktreeEntry,
} from './stale-init-lock';
import { holdsOnlyCheckedOutFiles } from './interrupted-content';
import { detachLinksSafely, unlinkRootEntries } from '../worktree/node-modules-root-entries';

const execFileAsync = promisify(execFile);
const logger = createLogger('git-operations/worktree-sweep');

/** How long a worktree must sit untouched before it may go. */
export const DEFAULT_IDLE_MS = 24 * 60 * 60 * 1000;
/** Places under the repository whose worktrees this sweep owns. */
const MANAGED_ROOTS = ['.worktrees', '.claude/worktrees'];
/** Owned by the session-based cleanup, which knows whether the task still runs. */
const TASK_WORKTREE = /^task-\d+-/;
/** auto-merge-premerge-gate.ts names its throwaway worktrees like this. */
const RATCHET_TEMP = /^rapitas-ratchet-/;
const GIT_TIMEOUT_MS = 60_000;

/** Why a worktree was kept. */
export type KeptReason =
  | 'locked'
  | 'task-owned'
  | 'outside-roots'
  | 'recent'
  | 'dirty'
  | 'unpreserved'
  | 'links-remaining'
  | 'remove-failed';

/** What one sweep did. */
export interface WorktreeSweepResult {
  examined: number;
  /** Removed worktree paths, `/`-separated. */
  removed: string[];
  kept: Array<{ path: string; reason: KeptReason }>;
  skipped?: 'fetch-failed' | 'worktree-list-failed';
}

/** Injectable collaborators and knobs. */
export interface WorktreeSweepDeps {
  git?: GitRunner;
  lookupPrs?: PullRequestLookup;
  now?: number;
  idleMs?: number;
}

const slash = (p: string) => p.replace(/\\/g, '/');

async function runGit(args: string[], cwd: string, timeoutMs = GIT_TIMEOUT_MS) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      // A never-checked-out worktree lists every file in status; past the 1 MiB
      // default the call fails and the worktree would be kept as dirty forever.
      maxBuffer: 32 * 1024 * 1024,
      timeout: timeoutMs,
      windowsHide: true,
    });
    return { code: 0, stdout };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { code: typeof code === 'number' ? code : -1, stdout: '' };
  }
}

function placeOf(path: string, baseDir: string): 'managed' | 'task' | 'temp' | 'outside' {
  const base = slash(resolve(baseDir));
  for (const root of MANAGED_ROOTS) {
    const prefix = `${base}/${root}/`;
    if (path.startsWith(prefix)) {
      const name = path.slice(prefix.length).split('/')[0] ?? '';
      if (path.slice(prefix.length).includes('/')) return 'outside';
      return root === '.worktrees' && TASK_WORKTREE.test(name) ? 'task' : 'managed';
    }
  }
  const temp = `${slash(resolve(tmpdir()))}/`;
  if (path.startsWith(temp) && RATCHET_TEMP.test(basename(path))) return 'temp';
  return 'outside';
}

/** Newest of the directory, its admin index and HEAD's commit time, in ms. */
async function lastTouched(git: GitRunner, entry: WorktreeEntry): Promise<number> {
  const times: number[] = [];
  try {
    times.push(statSync(entry.path).mtimeMs);
    const dotGit = join(entry.path, '.git');
    const gitdir = readFileSync(dotGit, 'utf8')
      .match(/^gitdir:\s*(.+)$/m)?.[1]
      ?.trim();
    if (gitdir) {
      const admin = isAbsolute(gitdir) ? gitdir : resolve(entry.path, gitdir);
      for (const f of ['index', 'HEAD']) {
        if (existsSync(join(admin, f))) times.push(statSync(join(admin, f)).mtimeMs);
      }
    }
  } catch {
    // An unreadable worktree counts as touched now, so it is kept.
    return Number.POSITIVE_INFINITY;
  }
  const committed = await git(['log', '-1', '--format=%ct', 'HEAD'], entry.path);
  if (committed.code === 0) times.push(Number(committed.stdout.trim()) * 1000);
  return Math.max(...times);
}

/** 深さにかかわらず解除し、失敗または未走査の場所があれば削除を拒否する。 */
function unlinkLinks(dir: string): boolean {
  return unlinkRootEntries(join(dir, 'node_modules')) && detachLinksSafely(dir);
}

/** Whether the list, read now, still shows the interrupted-add lock on `path`. */
async function stillInterrupted(git: GitRunner, baseDir: string, path: string): Promise<boolean> {
  const list = await git(['worktree', 'list', '--porcelain'], baseDir);
  const entry = list.code === 0 && parseWorktrees(list.stdout).find((e) => e.path === path);
  return !!entry && isInterruptedInitLock(entry);
}

/**
 * Remove idle, clean, preserved worktrees (see the module header for the rules).
 *
 * @param baseDir - Main repository root / メインリポジトリのルート
 * @param deps - Overrides for tests / テスト用の差し替え
 * @returns What was removed and why the rest were kept / 削除結果と残した理由
 */
export async function sweepIdleWorktrees(
  baseDir: string,
  deps: WorktreeSweepDeps = {},
): Promise<WorktreeSweepResult> {
  const git = deps.git ?? runGit;
  const lookupPrs =
    deps.lookupPrs ??
    (async (dir: string, branch: string) => {
      const { listPullRequestsForHead } = await import('../../../../github/pr-head-lookup');
      return listPullRequestsForHead(dir, branch);
    });
  const now = deps.now ?? Date.now();
  const idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  const result: WorktreeSweepResult = { examined: 0, removed: [], kept: [] };

  // "Preserved on the remote" is only true against a fresh view of it.
  // NOTE: The fetch is owned by origin-fetch-owner; a result younger than 14 min is reused.
  if (!(await ensureOriginFetched(baseDir, git))) {
    return { ...result, skipped: 'fetch-failed' };
  }
  const list = await git(['worktree', 'list', '--porcelain'], baseDir);
  if (list.code !== 0) return { ...result, skipped: 'worktree-list-failed' };
  const remotes = await git(['for-each-ref', '--format=%(refname)', 'refs/remotes/'], baseDir);
  const remoteRefs = new Set(remotes.stdout.split(/\r?\n/).filter(Boolean));

  // The first entry is always the main checkout.
  // Asked lazily, once: a sweep with no candidate never asks the remote again.
  let confirmedRefs: Set<string> | null = null;
  for (const entry of parseWorktrees(list.stdout).slice(1)) {
    result.examined++;
    const keep = (reason: KeptReason) => result.kept.push({ path: entry.path, reason });
    const place = placeOf(entry.path, baseDir);
    if (place === 'outside') {
      keep('outside-roots');
      continue;
    }
    if (place === 'task') {
      keep('task-owned');
      continue;
    }
    const interrupted = isInterruptedInitLock(entry);
    if (entry.locked && !interrupted) {
      keep('locked');
      continue;
    }
    if (now - (await lastTouched(git, entry)) < idleMs) {
      keep('recent');
      continue;
    }
    const status = await git(['status', '--porcelain', '--untracked-files=normal'], entry.path);
    if (status.code !== 0 || hasUncommittedWork(status.stdout, interrupted)) {
      keep('dirty');
      continue;
    }
    if (interrupted && !(await holdsOnlyCheckedOutFiles(entry.path))) {
      keep('dirty');
      continue;
    }
    confirmedRefs ??= await confirmRemoteTips(git, baseDir, remoteRefs);
    const preserved =
      !!entry.head &&
      (await isWorkPreserved(git, baseDir, entry.head, {
        remoteRefs,
        confirmedRefs,
        ...(entry.branch ? { branch: entry.branch, lookupPrs } : {}),
      }));
    if (!preserved) {
      keep('unpreserved');
      continue;
    }

    if (!unlinkLinks(entry.path)) {
      keep('links-remaining');
      continue;
    }
    // git removes a locked worktree only with a second --force, which would also
    // override anyone else's lock, so the reason is read again right before.
    if (interrupted && !(await stillInterrupted(git, baseDir, entry.path))) {
      keep('locked');
      continue;
    }
    const force = interrupted ? ['--force', '--force'] : ['--force'];
    const removed = await git(['worktree', 'remove', ...force, entry.path], baseDir);
    if (removed.code !== 0 && existsSync(entry.path)) {
      // git 実行中の変化も確認し、残存リンクや未走査部分を再帰削除しない。
      if (!unlinkLinks(entry.path)) {
        keep('links-remaining');
        continue;
      }
      // git refuses on a locked file; the directory is link-free, so a plain delete is safe.
      try {
        rmSync(entry.path, { recursive: true, force: true });
      } catch {
        /* checked below */
      }
    }
    // Prune skips locked entries. Unlock only once the directory is gone (git may
    // delete it and still fail): unlocking first and failing to delete would leave
    // it `dirty` on every later sweep.
    if (interrupted && removed.code !== 0 && !existsSync(entry.path)) {
      const unlocked = await git(['worktree', 'unlock', entry.path], baseDir);
      if (unlocked.code !== 0) {
        keep('remove-failed');
        continue;
      }
    }
    await git(['worktree', 'prune'], baseDir);
    if (existsSync(entry.path)) {
      keep('remove-failed');
      continue;
    }
    result.removed.push(entry.path);
  }

  if (result.removed.length > 0) {
    logger.info(
      { removed: result.removed, kept: result.kept.length },
      `[sweepIdleWorktrees] Removed ${result.removed.length} idle worktree(s)`,
    );
  }
  return result;
}
