/**
 * origin-pr-head
 *
 * Reads, through gh, the head a pull request was merged at and a file as it was
 * in that head. Read-only; not responsible for judging what the content means.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ghPath } from '../auto-merge-checks';
import type { GhRunner, PullRequestRef } from '../implementation-summary/pull-request-source';

const GH_TIMEOUT_MS = 10_000;

/** Where and when a pull request was merged. */
export interface MergedHead {
  sha: string;
  mergedAt: Date;
}

const runGh: GhRunner = async (args) => {
  // ghPath() is quoted for shell use; execFile takes the bare path.
  const { stdout } = await promisify(execFile)(ghPath().replace(/"/g, ''), args, {
    encoding: 'utf8',
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
};

/**
 * The head commit of a merged pull request.
 *
 * @param pr - Pull request with a known repository. / PR
 * @param gh - gh runner. / gh実行関数
 * @returns Head and merge time, or null when not merged or incomplete. / 未マージや欠落は null
 * @throws {Error} When gh fails or times out. / 取得失敗
 */
export async function readMergedHead(
  pr: PullRequestRef & { repo: string },
  gh: GhRunner = runGh,
): Promise<MergedHead | null> {
  const args = ['pr', 'view', String(pr.number), '--repo', pr.repo];
  const view = JSON.parse(await gh([...args, '--json', 'state,headRefOid,mergedAt'])) as {
    state?: string;
    headRefOid?: string;
    mergedAt?: string | null;
  };
  if (view.state !== 'MERGED' || !view.headRefOid || !view.mergedAt) return null;
  const mergedAt = new Date(view.mergedAt);
  return Number.isNaN(mergedAt.getTime()) ? null : { sha: view.headRefOid, mergedAt };
}

/**
 * A file's content at a commit.
 *
 * @param repo - `owner/name`. / リポジトリ
 * @param path - Repo-relative path. / 相対パス
 * @param sha - Commit to read at. / コミット
 * @param gh - gh runner. / gh実行関数
 * @returns File content. / 内容
 * @throws {Error} When the file is missing there, or gh fails. / 無い、または取得失敗
 */
export async function readFileAtRef(
  repo: string,
  path: string,
  sha: string,
  gh: GhRunner = runGh,
): Promise<string> {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return gh([
    'api',
    '-H',
    'Accept: application/vnd.github.raw+json',
    `repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(sha)}`,
  ]);
}
