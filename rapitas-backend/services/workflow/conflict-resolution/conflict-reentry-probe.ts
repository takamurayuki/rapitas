/**
 * Conflict re-entry probe
 *
 * Asks git whether the task branch still conflicts with its base right now,
 * without touching the working tree or index (`merge-tree`). Not responsible for
 * deciding what a retry does with the answer (conflict-reentry.ts).
 */
import { execFile } from 'child_process';

/** Limit for each git command; the retry request is waiting on it. */
const GIT_TIMEOUT_MS = 15_000;

/** Exit code (null when the command did not finish) and stdout of one git run. */
export interface ProbeRunResult {
  code: number | null;
  stdout: string;
}

/** Git runner that keeps the exit code, injectable for tests. */
export type ProbeRun = (args: string[], cwd: string) => Promise<ProbeRunResult>;

/** `unverifiable` is never "no conflicts". */
export type BranchConflictProbe =
  | { status: 'conflicted'; files: string[] }
  | { status: 'clean' }
  | { status: 'unverifiable'; note: string };

// NOTE: Not runGitCommand — it drops the exit code, and merge-tree reports "conflicts" as exit 1.
const defaultRun: ProbeRun = (args, cwd) =>
  new Promise((resolve) => {
    // On Windows a surviving grandchild can hold the pipes open past execFile's own timeout.
    const backstop = setTimeout(() => resolve({ code: null, stdout: '' }), GIT_TIMEOUT_MS + 1000);
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout) => {
        clearTimeout(backstop);
        const code = !error ? 0 : typeof error.code === 'number' ? error.code : null;
        resolve({ code: error?.killed ? null : code, stdout });
      },
    );
  });

const OID = /^[0-9a-f]{40,64}$/;
const unverifiable = (note: string): BranchConflictProbe => ({ status: 'unverifiable', note });

/**
 * Check whether merging `origin/<baseBranch>` into HEAD would conflict. Only the
 * exit code and NUL-separated paths are read, never git's (localized) messages.
 *
 * @param worktreePath - Task worktree / タスクの作業ツリー
 * @param baseBranch - Base branch to fetch and merge / 基点ブランチ
 * @param run - Git runner / git の実行
 * @returns The state; never throws / 状態（例外は出さない）
 */
export async function probeBranchConflicts(
  worktreePath: string,
  baseBranch: string,
  run: ProbeRun = defaultRun,
): Promise<BranchConflictProbe> {
  // A leading '-' would be parsed by git as an option.
  if (!baseBranch || baseBranch.startsWith('-')) return unverifiable('invalid base branch');
  try {
    const fetched = await run(['fetch', '--no-tags', 'origin', baseBranch], worktreePath);
    if (fetched.code !== 0) return unverifiable(`git fetch failed (exit ${fetched.code})`);
    const merged = await run(
      [
        'merge-tree',
        '--write-tree',
        '--name-only',
        '--no-messages',
        '-z',
        'HEAD',
        `origin/${baseBranch}`,
      ],
      worktreePath,
    );
    const [tree = '', ...rest] = merged.stdout.split('\0');
    const files = [...new Set(rest.filter(Boolean))];
    if (OID.test(tree) && merged.code === 0) return { status: 'clean' };
    if (OID.test(tree) && merged.code === 1 && files.length > 0) {
      return { status: 'conflicted', files };
    }
    return unverifiable(`unexpected merge-tree result (exit ${merged.code})`);
  } catch (err) {
    return unverifiable(err instanceof Error ? err.message : String(err));
  }
}
