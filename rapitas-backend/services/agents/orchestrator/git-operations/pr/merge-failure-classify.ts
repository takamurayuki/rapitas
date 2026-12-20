/**
 * merge-failure-classify
 *
 * Decides WHY `gh pr merge` failed by re-reading the PR from GitHub, never by matching the
 * error text. Not responsible for sending the merge or for filing the conflict task.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../../../../../config/logger';
import { ghPath } from './gh-cli-path';

const execFileAsync = promisify(execFile);
const logger = createLogger('git-operations/merge-failure-classify');
// `gh` hits the network; 120s bounds a hang (same budget as pr-merge-ops).
const READ_TIMEOUT_MS = 120_000;

/** What the failed merge turned out to be. / 失敗の分類 */
export type MergeFailureKind =
  /** The PR head differs from the one the merge was pinned to. */
  | 'head_moved'
  /** Same head, GitHub reports DIRTY (merge conflict). */
  | 'conflict'
  /** Same head, a settled non-DIRTY state: keep the original failure path. */
  | 'other'
  /** The re-read failed or the merge state is not settled (null / UNKNOWN). */
  | 'indeterminate';

/** The two fields read back together so they describe the same instant. / 同時に読む2項目 */
export interface PrReadback {
  headSha: string | null;
  mergeState: string | null;
}

/**
 * Classify a failed merge from a fresh read of the PR.
 *
 * NOTE: the error message is deliberately not an input — gh's message embeds the command
 * line, which contains `--match-head-commit <sha>`, so any text match on it fires for every failure.
 *
 * @param pinnedHead - Head SHA the merge was pinned to. / マージ前に確かめた先頭
 * @param read - Re-reads head and merge state in one call; may throw. / 読み直し
 * @returns The classification. / 分類
 */
export async function classifyMergeFailure(
  pinnedHead: string,
  read: () => Promise<PrReadback | null>,
): Promise<MergeFailureKind> {
  let back: PrReadback | null;
  try {
    back = await read();
  } catch (err) {
    logger.warn({ err }, '[classifyMergeFailure] Could not re-read the PR after the merge failed');
    return 'indeterminate';
  }
  if (!back || !back.headSha) return 'indeterminate';
  if (back.headSha !== pinnedHead) return 'head_moved';
  const state = back.mergeState?.toUpperCase();
  // UNKNOWN: GitHub is still computing mergeability right after a failure; do not guess.
  if (!state || state === 'UNKNOWN') return 'indeterminate';
  return state === 'DIRTY' ? 'conflict' : 'other';
}

/**
 * Read head SHA and merge state with one `gh pr view` so they cannot disagree.
 *
 * @param workingDirectory - Checkout scoping the gh call. / 作業ディレクトリ
 * @param prNumber - PR number. / PR番号
 * @param repository - `owner/repo`. / リポジトリ
 * @returns The readback, or null when the payload is unusable (gh failure throws). / 読み直し結果
 */
export async function readHeadAndMergeState(
  workingDirectory: string,
  prNumber: number,
  repository: string,
): Promise<PrReadback | null> {
  const { stdout } = await execFileAsync(
    ghPath(),
    ['pr', 'view', String(prNumber), '--json', 'headRefOid,mergeStateStatus', '--repo', repository],
    { cwd: workingDirectory, encoding: 'utf8', timeout: READ_TIMEOUT_MS },
  );
  const parsed = JSON.parse(stdout) as { headRefOid?: unknown; mergeStateStatus?: unknown };
  return {
    headSha: typeof parsed.headRefOid === 'string' ? parsed.headRefOid : null,
    mergeState: typeof parsed.mergeStateStatus === 'string' ? parsed.mergeStateStatus : null,
  };
}
