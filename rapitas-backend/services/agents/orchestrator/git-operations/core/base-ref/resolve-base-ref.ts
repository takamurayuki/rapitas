/**
 * GitOperations — Base Ref Resolution
 *
 * Resolves the commit a worktree branch forked from.
 * Not responsible for building the diff itself (see ../diff-structured.ts).
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../../../../../../config/logger';
import { assertSafeGitRef } from '../../../../../../utils/common/branch-name-generator';

const execAsync = promisify(exec);
// NOTE: Keeps the pre-split logger name so the fetch-failure warning stays traceable.
const logger = createLogger('git-operations/diff-structured');

/**
 * Resolve the commit the worktree branch forked from, so the diff reflects ALL
 * changes the branch introduced (committed + uncommitted): the agent commits
 * mid-run, after which a working-tree-only diff is empty.
 *
 * Tries `preferredBaseBranch` (the branch the worktree was cut from) FIRST —
 * the develop → main → master guess alone produced false "scope creep" via an
 * ancient merge-base on a stale `develop` (task 506). Each guess tries
 * `origin/<branch>` as well as the bare local name, whose shared ref can sit
 * stale for days (task 511).
 *
 * @param cwd - Worktree directory / ワークツリーのディレクトリ
 * @param preferredBaseBranch - The branch this task's worktree was cut from, when known / このタスクの分岐元ブランチ（既知の場合）
 * @returns Merge-base commit hash, or null when no base branch exists / マージベース、無ければnull
 */
export async function resolveBaseRef(
  cwd: string,
  preferredBaseBranch?: string | null,
): Promise<string | null> {
  // preferredBaseBranch is persisted DB data (theme.defaultBranch /
  // AgentExecutionConfig.targetBranch), not necessarily re-validated at read
  // time — re-check before it reaches a shell-interpolated git command
  // (defense-in-depth; the write path already runs assertSafeGitRef, but this
  // function must not trust that blindly).
  let safePreferred: string | null = null;
  if (preferredBaseBranch) {
    try {
      assertSafeGitRef(preferredBaseBranch, 'preferredBaseBranch');
      safePreferred = preferredBaseBranch;
    } catch {
      // Unsafe/malformed value — ignore it and fall through to the heuristic.
    }
  }
  // Refresh origin/<preferredBaseBranch> before comparing merge-bases below.
  // Nothing else in the verification pipeline runs `git fetch` for this
  // worktree (PRs land on the base branch via `gh pr merge`/GitHub API, which
  // never touches local remote-tracking refs; ci_repair reuses the SAME
  // worktree call after call — see createWorktree's "reuse instead of
  // creating a new one" path). Without this, "prefer origin's newer
  // merge-base" (task 511) keeps comparing against a frozen, pre-merge
  // `origin/<branch>` for the whole lifetime of a long self-repair loop, so
  // already-merged commits (task 516: f6499a25/#323, 058cca2d/#333) still
  // misread as this task's own scope creep. Best-effort: a transient
  // network/offline failure must not hard-fail verification — it just falls
  // back to whatever `origin/<branch>` already has locally.
  if (safePreferred) {
    try {
      await execAsync(`git fetch origin ${safePreferred}`, {
        cwd,
        encoding: 'utf8',
        timeout: 15_000,
      });
    } catch (err) {
      logger.warn(
        { err, cwd, branch: safePreferred },
        '[resolveBaseRef] git fetch origin failed — comparing against local refs only',
      );
    }
  }
  // Per branch NAME, try origin/<name> AND local <name>, then keep the NEWER
  // of the two merge-bases — that is the true fork point. Preferring origin
  // unconditionally (the task-511 fix for a stale local branch) breaks the
  // mirrored case: a local-first repo accumulates UNPUSHED commits on the base
  // branch, merge-base against origin lands BEFORE them, and every unpushed
  // commit bleeds into "this task's diff" (observed as "36/37 files are
  // unrelated" adversarial-review rejections). Mirrors automated-verifier.ts's
  // diffBaseRef.
  const groups = [
    ...(safePreferred ? [[`origin/${safePreferred}`, safePreferred]] : []),
    ['origin/develop', 'develop'],
    ['origin/main', 'main'],
    ['origin/master', 'master'],
  ];
  for (const group of groups) {
    const bases: string[] = [];
    for (const candidate of group) {
      try {
        const { stdout } = await execAsync(`git merge-base HEAD ${candidate}`, {
          cwd,
          encoding: 'utf8',
        });
        const base = stdout.trim();
        if (base && !bases.includes(base)) bases.push(base);
      } catch {
        // candidate branch doesn't exist in this repo — try the next one.
      }
    }
    if (bases.length === 1) return bases[0]!;
    if (bases.length === 2) {
      // Exit 0 = bases[0] is an ancestor of bases[1] → bases[1] is newer.
      // On divergence (neither is an ancestor) keep origin's base (task 511).
      try {
        await execAsync(`git merge-base --is-ancestor ${bases[0]} ${bases[1]}`, {
          cwd,
          encoding: 'utf8',
        });
        return bases[1]!;
      } catch {
        return bases[0]!;
      }
    }
  }
  return null;
}
