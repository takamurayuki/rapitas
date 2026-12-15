/**
 * AutoRestartMergedCodeGitIO
 *
 * Thin git I/O layer for the merged-code auto-restart: capture the boot
 * commit, count origin commits ahead of it, check tree cleanliness, and
 * fast-forward. All commands go through runGitCommand (array-form execFile)
 * against the backend's own checkout (process cwd — git resolves the repo
 * root upward), never a theme workingDirectory.
 * Not responsible for deciding whether to restart — see decision.ts.
 */
import { runGitCommand } from '../../github/git-exec';
import { createLogger } from '../../../config/logger';
import { ensureOriginFetched } from '../origin-fetch/origin-fetch-owner';

const log = createLogger('auto-restart-merged-code:git');

/**
 * Capture the commit this backend process booted on.
 *
 * @returns HEAD commit hash, or null when git is unavailable / 起動時HEAD、取得失敗時はnull
 */
export async function captureStartupCommit(): Promise<string | null> {
  try {
    const head = await runGitCommand(['rev-parse', 'HEAD'], undefined, { skipLog: true });
    return head || null;
  } catch {
    return null;
  }
}

/**
 * Fetch origin/<branch> and count commits ahead of the given startup commit.
 * The startup commit (not the current local HEAD) is the base so a completed
 * fast-forward pull without a restart keeps reporting a non-zero count until
 * the process actually relaunches on the new code.
 *
 * @param startupCommit - Commit the process booted on / 起動時コミット
 * @param branch - Branch name to compare against (e.g. develop) / 比較対象ブランチ名
 * @param maxFetchAgeMs - Reuse the shared origin fetch younger than this; 0 forces a fresh one / 共有fetchの再利用期限（0で強制取得）
 * @returns Ahead count, or null when fetch/rev-list failed (skip this tick) / 未活性コミット数、失敗時はnull
 */
export async function fetchAndCountAhead(
  startupCommit: string,
  branch: string,
  maxFetchAgeMs?: number,
): Promise<number | null> {
  try {
    // NOTE: The fetch is owned by origin-fetch-owner so the 30s restart-wait loop and the
    // worktree cleanup reuse one result instead of each spawning git fetch.
    const fetched = await ensureOriginFetched(
      process.cwd(),
      async (args, _cwd, timeoutMs) => {
        try {
          await runGitCommand(args, undefined, { skipLog: true, timeoutMs });
          return { code: 0 };
        } catch (err) {
          log.warn({ err }, '[auto-restart] origin fetch failed');
          return { code: 1 };
        }
      },
      { maxAgeMs: maxFetchAgeMs },
    );
    if (!fetched) return null;
    const out = await runGitCommand(
      ['rev-list', '--count', `${startupCommit}..origin/${branch}`],
      undefined,
      { skipLog: true },
    );
    const count = Number.parseInt(out, 10);
    return Number.isFinite(count) ? count : null;
  } catch (err) {
    log.warn({ err, branch }, '[auto-restart] fetch/rev-list failed — skipping this tick');
    return null;
  }
}

/**
 * List file paths changed between the startup commit and origin/<branch>
 * (`git diff --name-only`). Input for the merge-urgency classification —
 * compares already-fetched local refs only, so no network I/O happens here.
 *
 * @param startupCommit - Commit the process booted on / 起動時コミット
 * @param branch - Branch name to compare against (e.g. develop) / 比較対象ブランチ名
 * @returns Changed paths, or [] on failure (= unknown change set, classified as boundary) / 変更パス一覧（失敗時は空配列）
 */
export async function listChangedPaths(startupCommit: string, branch: string): Promise<string[]> {
  try {
    const out = await runGitCommand(
      ['diff', '--name-only', `${startupCommit}..origin/${branch}`],
      undefined,
      { skipLog: true, timeoutMs: 60_000 },
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (err) {
    log.warn({ err, branch }, '[auto-restart] diff --name-only failed — change set unknown');
    return [];
  }
}

/**
 * Whether the working tree has no uncommitted changes. A dirty tree blocks
 * the fast-forward pull (self-dev agents may be editing the primary checkout).
 *
 * @returns True when `git status --porcelain` output is empty / 未コミット変更がなければtrue
 */
export async function isWorkingTreeClean(): Promise<boolean> {
  try {
    const out = await runGitCommand(['status', '--porcelain'], undefined, { skipLog: true });
    return out.length === 0;
  } catch (err) {
    // NOTE: Treat "can't tell" as dirty — never pull over an unknown tree state.
    log.warn({ err }, '[auto-restart] git status failed — treating tree as dirty');
    return false;
  }
}

/**
 * Fast-forward the local branch to origin/<branch>. `--ff-only` makes git
 * itself fail safely on divergence or conflicts (no force pull / reset).
 *
 * @param branch - Branch name to fast-forward to / fast-forward先ブランチ名
 * @returns True on success, false on any failure / 成功時true、失敗時false
 */
export async function fastForwardToRemote(branch: string): Promise<boolean> {
  try {
    await runGitCommand(['merge', '--ff-only', `origin/${branch}`], undefined, {
      skipLog: true,
      timeoutMs: 60_000,
    });
    return true;
  } catch (err) {
    log.warn({ err, branch }, '[auto-restart] fast-forward merge failed — restart skipped');
    return false;
  }
}
