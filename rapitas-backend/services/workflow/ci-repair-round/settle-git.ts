/**
 * ci-repair-round / settle-git
 *
 * git reads for closing a CI-repair round (task 1747): whether the PR head is
 * the verified commit, or that commit with only the base branch merged in, and
 * whether the worktree holds anything that is not on the PR. Every git error
 * classifies as unreadable, which never closes a round (merges cannot be undone).
 * Also holds the probe of every git / gh read the settle pass makes and the
 * parse of the gates file it reads. Not responsible for the decision itself
 * (settle-judge.ts).
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import type { PrCheck } from '../auto-merge-checks';
import type { PublishTarget } from './publish-target';
import type { HeadRelation, SettleGates, SettleInput, WorktreeVerdict } from './settle-judge';

/** git runner shape — injectable for tests. */
export type SettleGitRunner = (args: string[], cwd: string) => Promise<string>;

const execFileAsync = promisify(execFile);

/**
 * Default runner: throws on a non-zero exit (conflicts included).
 * NOTE: execFile instead of github/git-exec — that module's telemetry imports
 * pull in the database client, which this read-only module never needs.
 */
export const defaultSettleGit: SettleGitRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
    timeout: 120_000,
  });
  return stdout.trim();
};

/** Classification plus the merge commits it inspected (stored as evidence). */
export interface HeadClassification {
  relation: HeadRelation;
  mergeCommits: string[];
}

/** Heads whose relation is being classified. */
export interface ClassifyRefs {
  verifiedHead: string;
  prHead: string;
  /** PR head branch, fetched so `prHead` is present locally. */
  branch: string;
  /** Base branch whose merges are the only change allowed. */
  baseBranch: string;
}

const SHA_RE = /^[0-9a-f]{40}$/i;

/** True when `ancestor` is `of` or one of its ancestors; throws when git cannot tell. */
async function isAncestor(
  git: SettleGitRunner,
  cwd: string,
  ancestor: string,
  of: string,
): Promise<boolean> {
  // NOTE: merge-base rather than `--is-ancestor`: the latter exits 1 for "no",
  // which the runner cannot tell apart from a failure.
  const base = await git(['merge-base', ancestor, of], cwd);
  return base.trim() === ancestor;
}

/**
 * Classify the PR head against the verified commit.
 *
 * `merge_only` requires every first-parent commit after the verified one to be
 * a two-parent merge of a base-branch commit whose tree equals what git's own
 * merge produces (`merge-tree --write-tree`), so a hand-resolved conflict or a
 * change slipped into a merge is never treated as "only develop".
 *
 * @param cwd - Worktree of the PR's repository / PR のリポジトリの作業場所
 * @param refs - Verified head, PR head and branches / 検証済みと PR の先頭
 * @param git - git runner / git 実行関数
 * @returns The relation; any git error is `unreadable` / 関係。git の失敗は unreadable
 */
export async function classifyHead(
  cwd: string,
  refs: ClassifyRefs,
  git: SettleGitRunner = defaultSettleGit,
): Promise<HeadClassification> {
  const { verifiedHead, prHead, branch, baseBranch } = refs;
  if (prHead === verifiedHead) return { relation: 'same', mergeCommits: [] };
  try {
    await git(['fetch', '--no-tags', 'origin', branch, baseBranch], cwd);
    if (!(await isAncestor(git, cwd, verifiedHead, prHead))) {
      return { relation: 'task_changes', mergeCommits: [] };
    }
    const lines = (
      await git(['rev-list', '--first-parent', '--parents', `${verifiedHead}..${prHead}`], cwd)
    )
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((parts) => parts.length > 0 && SHA_RE.test(parts[0]));
    if (lines.length === 0) return { relation: 'unreadable', mergeCommits: [] };
    // rev-list lists newest first; the oldest commit's first parent must be the verified one.
    if (lines[lines.length - 1][1] !== verifiedHead) {
      return { relation: 'task_changes', mergeCommits: [] };
    }
    const merges: string[] = [];
    for (const [commit, first, second, ...rest] of lines) {
      if (!first || !second || rest.length > 0)
        return { relation: 'task_changes', mergeCommits: [] };
      if (!(await isAncestor(git, cwd, second, `refs/remotes/origin/${baseBranch}`))) {
        return { relation: 'task_changes', mergeCommits: [] };
      }
      const expected = (await git(['merge-tree', '--write-tree', first, second], cwd))
        .split('\n')[0]
        .trim();
      const actual = (await git(['rev-parse', `${commit}^{tree}`], cwd)).trim();
      if (!SHA_RE.test(expected) || expected !== actual) {
        return { relation: 'task_changes', mergeCommits: [] };
      }
      merges.push(commit);
    }
    return { relation: 'merge_only', mergeCommits: merges };
  } catch {
    return { relation: 'unreadable', mergeCommits: [] };
  }
}

/**
 * Whether the worktree is on the PR branch with nothing uncommitted and no
 * local commit missing from the PR head. Behind the PR head is fine: GitHub's
 * update-branch moves the head without touching the worktree.
 *
 * @param cwd - Worktree / 作業場所
 * @param branch - PR head branch / PR のブランチ
 * @param prHead - PR head SHA (must be present locally, see {@link classifyHead}) / PR の先頭
 * @param git - git runner / git 実行関数
 * @returns ok, or why the worktree blocks closing / 閉じてよいか
 */
export async function readWorktree(
  cwd: string,
  branch: string,
  prHead: string,
  git: SettleGitRunner = defaultSettleGit,
): Promise<WorktreeVerdict> {
  try {
    const current = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
    if (current !== branch) return { ok: false, reason: 'worktree_unreadable' };
    const status = await git(['status', '--porcelain', '--untracked-files=all'], cwd);
    if (status.trim().length > 0) return { ok: false, reason: 'worktree_dirty' };
    const local = (await git(['rev-parse', 'HEAD'], cwd)).trim();
    if (!SHA_RE.test(local)) return { ok: false, reason: 'worktree_unreadable' };
    if (!(await isAncestor(git, cwd, local, prHead)))
      return { ok: false, reason: 'unpushed_changes' };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'worktree_unreadable' };
  }
}

/**
 * Parse the gates file into required and conditional names.
 *
 * @param text - Body of quality-gates.json, or null when unreadable / ゲート定義の本文
 * @returns The split names, or null when unparseable or no required check is listed / 読めなければ null
 */
export function parseSettleGates(text: string | null): SettleGates | null {
  if (text == null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const checks = (parsed as { checks?: unknown } | null)?.checks;
  if (!Array.isArray(checks)) return null;
  const gates: SettleGates = { required: [], conditional: [] };
  for (const entry of checks) {
    const { name, mode } = (entry ?? {}) as { name?: unknown; mode?: unknown };
    if (typeof name !== 'string' || name.trim() === '' || typeof mode !== 'string') return null;
    if (mode === 'required') gates.required.push(name);
    else if (mode === 'conditional') gates.conditional.push(name);
  }
  // No required name would make "every required check passed" vacuously true.
  return gates.required.length > 0 ? gates : null;
}

/** git / gh reads of the settle pass — injectable so tests never reach GitHub. */
export interface SettleProbe {
  resolveTarget(taskId: number): Promise<PublishTarget | null>;
  readPrHead(cwd: string, prNumber: number): Promise<string | null>;
  readChecks(cwd: string, prNumber: number): Promise<PrCheck[] | null>;
  /** Body of .github/quality-gates.json; null when unreadable. */
  readGatesText(): string | null;
  classify(cwd: string, refs: ClassifyRefs): Promise<HeadClassification>;
  readWorktree(cwd: string, branch: string, prHead: string): Promise<WorktreeVerdict>;
}

/**
 * Production probe; dynamic imports keep the gh modules (which tests mock
 * partially) out of this module's static graph.
 *
 * @returns Probe backed by gh, git and the gates file / 本番の読み取り
 */
export async function defaultSettleProbe(): Promise<SettleProbe> {
  const [checks, target, gates] = await Promise.all([
    import('../auto-merge-checks'),
    import('./publish-target'),
    import('../quality-gates-definition'),
  ]);
  return {
    resolveTarget: (taskId) => target.resolvePublishTarget(taskId),
    readPrHead: (cwd, pr) => checks.readHeadSha(cwd, pr),
    readChecks: (cwd, pr) => checks.readPrChecks(cwd, pr),
    readGatesText: () => {
      try {
        return readFileSync(gates.QUALITY_GATES_FILE, 'utf8');
      } catch {
        return null;
      }
    },
    classify: (cwd, refs) => classifyHead(cwd, refs),
    readWorktree: (cwd, branch, head) => readWorktree(cwd, branch, head),
  };
}

/** The live part of the settle input, plus the merge commits for the evidence. */
export type LiveReads = Pick<
  SettleInput,
  'prHead' | 'prHeadAfterChecks' | 'checks' | 'gates' | 'relation' | 'worktree'
> & { mergeCommits: string[] };

/**
 * Read the PR head (before and after its checks), the checks, the gates, the
 * head relation and the worktree. Later reads are skipped once an earlier one
 * already rules the settle out, so a refused round costs no extra git.
 *
 * @param p - Probe / 読み取りの依存
 * @param target - PR and worktree / PR と作業場所
 * @param verifiedHead - Verified commit / 検証済みのコミット
 * @returns What could be read; unread parts are null / 読めた値（読めなければ null）
 */
export async function readLive(
  p: SettleProbe,
  target: PublishTarget,
  verifiedHead: string,
): Promise<LiveReads> {
  const { cwd, prNumber, branch, baseBranch } = target;
  const prHead = await p.readPrHead(cwd, prNumber);
  const checks = prHead ? await p.readChecks(cwd, prNumber) : null;
  const prHeadAfterChecks = prHead ? await p.readPrHead(cwd, prNumber) : null;
  const gates = parseSettleGates(p.readGatesText());
  const classified =
    prHead && checks && prHead === prHeadAfterChecks
      ? await p.classify(cwd, { verifiedHead, prHead, branch, baseBranch })
      : null;
  const worktree =
    prHead && classified && classified.relation !== 'unreadable'
      ? await p.readWorktree(cwd, branch, prHead)
      : null;
  return {
    prHead,
    prHeadAfterChecks,
    checks,
    gates,
    relation: classified?.relation ?? null,
    worktree,
    mergeCommits: classified?.mergeCommits ?? [],
  };
}
