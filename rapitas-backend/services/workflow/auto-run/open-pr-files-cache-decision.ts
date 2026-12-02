/**
 * OpenPrFilesCache — decision lookup
 *
 * Reads one PR's state, changed files, head commit and reviews straight from
 * GitHub, uncached, for the human-decision inbox and the pre-merge guard.
 * Unlike the cached lookup in open-pr-files-cache.ts this never fails open: a
 * failed or unidentifiable lookup throws, so "could not tell" is never read as
 * "no protected files" or "already approved".
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

/** One review as `gh pr view --json reviews` reports it. */
export interface PrReviewSnapshot {
  author: string;
  /** APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING */
  state: string;
  /** Commit the review was made on; null when gh did not say. */
  commitSha: string | null;
}

/** A PR as GitHub reports it now. */
export interface PrDecisionSnapshot {
  /** OPEN | CLOSED | MERGED (upper-cased). */
  state: string;
  files: string[];
  headSha: string | null;
  reviews: PrReviewSnapshot[];
}

/** Which PR to read. `repository` (owner/repo) is preferred over cwd's default remote. */
export interface PrDecisionTarget {
  prNumber: number;
  repository: string | null;
  cwd: string | null;
}

/** Injectable side effect for unit tests. */
export interface PrDecisionDeps {
  execGh: (command: string, cwd: string) => Promise<string>;
}

/** Mirrors open-pr-files-cache's resolution; duplicated so the two modules mock independently. */
function ghPath(): string {
  return process.platform === 'win32' ? '"C:\\Program Files\\GitHub CLI\\gh.exe"' : 'gh';
}

const defaultDeps: PrDecisionDeps = {
  execGh: async (command, cwd) => {
    // NOTE: 15s cap, same reason as open-pr-files-cache — an uncapped gh can hang on a credential prompt.
    const { stdout } = await execAsync(command, { cwd, encoding: 'utf8', timeout: 15_000 });
    return stdout;
  },
};

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

/**
 * Read a PR's current decision-relevant state.
 *
 * @param target - PR number with its repository and/or checkout / 対象PR
 * @param deps - Injectable gh runner (tests) / テスト用注入
 * @returns The PR's state, files, head and reviews / PRの状態
 * @throws {Error} When neither a repository nor a checkout identifies the PR, or gh fails / 特定不能・取得失敗時
 */
export async function fetchPrDecisionState(
  target: PrDecisionTarget,
  deps: PrDecisionDeps = defaultDeps,
): Promise<PrDecisionSnapshot> {
  const repoFlag =
    target.repository && REPO_RE.test(target.repository) ? ` --repo ${target.repository}` : '';
  // Without --repo, gh resolves the PR number against cwd's remote; with neither, any answer could be another repo's PR.
  if (!repoFlag && !target.cwd) throw new Error(`PR #${target.prNumber}: no repository to ask`);
  const cwd = target.cwd ?? process.cwd();
  const stdout = await deps.execGh(
    `${ghPath()} pr view ${target.prNumber}${repoFlag} --json state,files,headRefOid,reviews`,
    cwd,
  );
  const parsed = JSON.parse(stdout) as {
    state?: string;
    files?: Array<{ path?: string }>;
    headRefOid?: string;
    reviews?: Array<{ author?: { login?: string }; state?: string; commit?: { oid?: string } }>;
  };
  if (typeof parsed.state !== 'string') throw new Error(`PR #${target.prNumber}: no state`);
  return {
    state: parsed.state.toUpperCase(),
    files: (parsed.files ?? []).map((f) => (f.path ?? '').trim()).filter((p) => p.length > 0),
    headSha: parsed.headRefOid ? parsed.headRefOid : null,
    reviews: (parsed.reviews ?? []).map((r) => ({
      author: r.author?.login ?? '',
      state: (r.state ?? '').toUpperCase(),
      commitSha: r.commit?.oid ?? null,
    })),
  };
}
