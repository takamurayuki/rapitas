/**
 * WorkPreserved
 *
 * One answer to "is this commit's work kept somewhere other than this
 * machine?", shared by the local-branch prune and the worktree sweep so the
 * two never disagree about what is safe to delete. Not responsible for
 * deleting anything.
 *
 * Preserved means: the tip is an ancestor of origin/develop or origin/main,
 * or an ancestor of (or equal to) the head of a MERGED/CLOSED pull request
 * from that branch — the second case covers squash merges, whose commits
 * never become ancestors of develop.
 */
import { invalidateOriginFetch } from '../../../../scheduling/origin-fetch/origin-fetch-owner';
import type { PullRequestHead } from '../../../../github/pr-head-lookup';

/** Outcome of one git invocation; never thrown, so "unknown" is always explicit. */
export interface GitResult {
  /** Exit code, or -1 when git could not be run or timed out. */
  code: number;
  stdout: string;
}

/** Runs git in a directory. */
export type GitRunner = (args: string[], cwd: string, timeoutMs?: number) => Promise<GitResult>;

/** Looks up the pull requests opened from a branch; null when the lookup failed. */
export type PullRequestLookup = (
  repoDir: string,
  branch: string,
) => Promise<PullRequestHead[] | null>;

/** Remote branches whose history counts as kept. */
export const PRESERVING_REFS = ['refs/remotes/origin/develop', 'refs/remotes/origin/main'];

/**
 * `git merge-base --is-ancestor`.
 *
 * @param git - Git runner / git 実行関数
 * @param baseDir - Repository root / リポジトリのルート
 * @param commit - Candidate ancestor / 祖先候補
 * @param of - Descendant ref or commit / 子孫側
 * @returns true / false, or null when git could not tell / 判定（不明は null）
 */
export async function isAncestor(
  git: GitRunner,
  baseDir: string,
  commit: string,
  of: string,
): Promise<boolean | null> {
  const r = await git(['merge-base', '--is-ancestor', commit, of], baseDir);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  return null;
}

/**
 * Which preserving refs still point where the REMOTE says they do right now. The fetch behind
 * remoteRefs may be up to 14 minutes old and shared by several callers; if the remote was rewound
 * since (force-push, revert of main), a tip that is an ancestor of the stale local ref is no
 * longer provably kept. Only refs whose local oid equals `git ls-remote` count.
 *
 * @param git - Git runner / git 実行関数
 * @param baseDir - Repository root / リポジトリのルート
 * @param remoteRefs - Remote refs that exist locally / ローカルにあるリモート参照
 * @returns Confirmed refs; empty when the remote cannot be asked / 確認できた参照。照会不能なら空
 */
export async function confirmRemoteTips(
  git: GitRunner,
  baseDir: string,
  remoteRefs: Set<string>,
): Promise<Set<string>> {
  const confirmed = new Set<string>();
  const present = PRESERVING_REFS.filter((ref) => remoteRefs.has(ref));
  if (present.length === 0) return confirmed;
  const remote = await git(
    [
      'ls-remote',
      '--refs',
      'origin',
      ...present.map((r) => r.replace('refs/remotes/origin/', 'refs/heads/')),
    ],
    baseDir,
    60_000,
  );
  if (remote.code !== 0) return confirmed;
  const oids = new Map<string, string>();
  for (const line of remote.stdout.split(/\r?\n/)) {
    const [oid, name] = line.split(/\s+/);
    if (oid && name) oids.set(name, oid);
  }
  for (const ref of present) {
    const local = await git(['rev-parse', '--verify', '--quiet', ref], baseDir);
    const want = oids.get(ref.replace('refs/remotes/origin/', 'refs/heads/'));
    if (local.code === 0 && want && local.stdout.trim() === want) confirmed.add(ref);
  }
  // The shared fetch is stale for this repo: have the next cycle fetch again.
  if (confirmed.size < present.length) invalidateOriginFetch();
  return confirmed;
}

/**
 * Whether a commit's work is preserved on the remote.
 *
 * @param git - Git runner / git 実行関数
 * @param baseDir - Repository root / リポジトリのルート
 * @param tip - The commit / 対象コミット
 * @param options.branch - Branch name, for the pull-request check; omit for a detached HEAD / ブランチ名
 * @param options.remoteRefs - Remote refs that exist after the last fetch / fetch 後に存在するリモート参照
 * @param options.confirmedRefs - Refs confirmed against the live remote (confirmRemoteTips); only these count for the ancestor check / 実リモートで確認済みの参照
 * @param options.lookupPrs - Pull-request lookup; omit to skip that check / PR 検索
 * @returns true only when provably preserved; false when unknown / 保存済みと証明できたときだけ true
 */
export async function isWorkPreserved(
  git: GitRunner,
  baseDir: string,
  tip: string,
  options: {
    branch?: string;
    remoteRefs: Set<string>;
    confirmedRefs: Set<string>;
    lookupPrs?: PullRequestLookup;
  },
): Promise<boolean> {
  for (const ref of PRESERVING_REFS) {
    if (
      options.remoteRefs.has(ref) &&
      options.confirmedRefs.has(ref) &&
      (await isAncestor(git, baseDir, tip, ref)) === true
    ) {
      return true;
    }
  }
  if (!options.branch || !options.lookupPrs) return false;
  const prs = await options.lookupPrs(baseDir, options.branch);
  for (const pr of prs ?? []) {
    if (pr.state !== 'MERGED' && pr.state !== 'CLOSED') continue;
    if (pr.headRefOid === tip || (await isAncestor(git, baseDir, tip, pr.headRefOid)) === true) {
      return true;
    }
  }
  return false;
}
