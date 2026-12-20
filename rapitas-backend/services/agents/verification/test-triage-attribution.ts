/**
 * test-triage-attribution
 *
 * Attributes failing tests when the baseline comparison is unavailable: a file
 * this change ADDED needs no baseline to be blamed on it (task 2144). Not
 * responsible for running tests or for the baseline comparison itself.
 */
import { join, relative } from 'path';
import { createLogger } from '../../../config/logger';
import type { TriageResult } from './test-triage';
import { runTriageCmd } from './test-triage-measured';
import { diffBaseRef } from './verifier-changed-files';

const log = createLogger('agents:verification:test-triage');

/**
 * Returns the files that git positively reports as added since the fork point
 * (committed, staged or untracked) and that the fork point does not have. A
 * failed git command confirms nothing, so an unconfirmed file is never blamed
 * on the change.
 *
 * @param workdir - Agent's worktree root / worktree ルート
 * @param projectRoot - Directory the files are relative to / ファイルの基準ディレクトリ
 * @param files - Test files (relative to projectRoot) / 対象テスト
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @returns The added subset of `files` / 追加されたファイル
 */
export async function findAddedTestFiles(
  workdir: string,
  projectRoot: string,
  files: string[],
  preferredBaseBranch?: string | null,
): Promise<string[]> {
  const base = await diffBaseRef(workdir, preferredBaseBranch);
  const added = new Set<string>();
  // NOTE: -z keeps non-ASCII names unquoted. --no-renames makes a renamed test count as
  // added, matching the baseline path, where its new name does not exist either.
  for (const command of [
    `git diff ${base} -z --name-only --diff-filter=A --no-renames`,
    'git ls-files --others --exclude-standard -z',
  ]) {
    const res = await runTriageCmd(command, workdir);
    if (res.code !== 0) continue;
    for (const path of res.stdout.split('\0')) if (path) added.add(path);
  }
  const repoPath = (f: string) => relative(workdir, join(projectRoot, f)).replace(/\\/g, '/');
  const candidates = files.filter((f) => added.has(repoPath(f)));
  if (candidates.length === 0) return [];
  // NOTE: "untracked" is not "added": a file the base has can be untracked (rm --cached,
  // deleted then recreated, old path of a rename restored). The exit code is checked so
  // that an unreadable tree is not mistaken for an empty one.
  const tree = await runTriageCmd(`git ls-tree -r -z --name-only --full-tree ${base}`, workdir);
  if (tree.code !== 0) return [];
  const inBase = new Set(tree.stdout.split('\0'));
  return candidates.filter((f) => !inBase.has(repoPath(f)));
}

/**
 * Classifies the failing files without a baseline.
 *
 * @param workdir - Agent's worktree root / worktree ルート
 * @param projectRoot - Test run root / テスト実行ルート
 * @param currentFailing - Files that failed one by one / 単体実行で失敗したファイル
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @param findAdded - Injection point for tests / テスト用差し替え
 * @returns Added files as new failures and the rest as unattributed, or null when none is
 *   confirmed as added / 追加分を新規失敗にした分類、追加が無ければ null
 */
export async function attributeWithoutBaseline(
  workdir: string,
  projectRoot: string,
  currentFailing: string[],
  preferredBaseBranch?: string | null,
  findAdded: typeof findAddedTestFiles = findAddedTestFiles,
): Promise<TriageResult | null> {
  try {
    const added = await findAdded(workdir, projectRoot, currentFailing, preferredBaseBranch);
    if (added.length === 0) return null;
    log.info({ added }, 'test-triage: failing tests were added by this change');
    return {
      preExisting: [],
      newFailures: added,
      unattributed: currentFailing.filter((f) => !added.includes(f)),
    };
  } catch (err) {
    log.warn({ err }, 'test-triage: cannot determine added files, triage indeterminate');
    return null;
  }
}
