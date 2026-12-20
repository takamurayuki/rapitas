/**
 * RemoteBranchPruneGithub
 *
 * The two GitHub calls of the remote branch prune: listing open PRs and deleting a
 * branch ref. Not responsible for deciding what may be deleted.
 */

import { toOwnerRepoString, type OwnerRepo } from '../../../../github/owner-repo';

/** Runs `gh` with the given arguments and returns its stdout. */
export type GhRunner = (args: string[]) => Promise<string>;

/** Head and base branch of one open PR. */
export interface OpenPrRef {
  headRefName: string;
  baseRefName: string;
}

/** The open PRs, or why they cannot be known completely. */
export type OpenPrList =
  | { ok: true; prs: OpenPrRef[] }
  | { ok: false; reason: 'command-failed' | 'unreadable' | 'truncated' };

/** A list this long may have been cut off, so it proves nothing about what is absent. */
export const OPEN_PR_LIST_LIMIT = 200;

const isOpenPrRef = (v: unknown): v is OpenPrRef => {
  const r = v as Partial<OpenPrRef> | null;
  return typeof r?.headRefName === 'string' && typeof r.baseRefName === 'string';
};

/**
 * List the head and base of every open PR of a repository.
 *
 * @param gh - gh runner / ghの実行関数
 * @param repo - Target repository / 対象リポジトリ
 * @returns The PRs, or `ok: false` when the list may be incomplete / 一覧。不完全な可能性があれば ok:false
 */
export async function listOpenPrRefs(gh: GhRunner, repo: OwnerRepo): Promise<OpenPrList> {
  let output: string;
  try {
    output = await gh([
      'pr',
      'list',
      '--repo',
      toOwnerRepoString(repo),
      '--state',
      'open',
      '--limit',
      String(OPEN_PR_LIST_LIMIT),
      '--json',
      'number,headRefName,baseRefName',
    ]);
  } catch {
    return { ok: false, reason: 'command-failed' };
  }
  let parsed: unknown;
  try {
    // NOTE: With --json, gh prints `[]` for no PRs; empty output is not an answer.
    parsed = JSON.parse(output);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (!Array.isArray(parsed) || !parsed.every(isOpenPrRef)) {
    return { ok: false, reason: 'unreadable' };
  }
  if (parsed.length >= OPEN_PR_LIST_LIMIT) return { ok: false, reason: 'truncated' };
  return { ok: true, prs: parsed };
}

/**
 * Delete a branch ref on GitHub. Unlike `git push --delete`, this runs no git hook.
 *
 * @param gh - gh runner / ghの実行関数
 * @param repo - Target repository / 対象リポジトリ
 * @param branch - Branch name, already restricted to URL-safe characters / URLに安全な文字だけのブランチ名
 * @returns Null on success, else the failure / 成功ならnull、失敗ならそのエラー
 */
export async function deleteRemoteRef(
  gh: GhRunner,
  repo: OwnerRepo,
  branch: string,
): Promise<Error | null> {
  try {
    await gh(['api', '-X', 'DELETE', `repos/${toOwnerRepoString(repo)}/git/refs/heads/${branch}`]);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}
