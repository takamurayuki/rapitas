/**
 * project-required-checks
 *
 * Reads, through `gh`, which of a PR's checks its OWN repository requires.
 * NOT responsible for judging them (project-checks.ts).
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '../../../config/logger';

const execAsync = promisify(exec);
const log = createLogger('workflow:auto-merge-project-checks');

// NOTE: local copy of auto-merge-checks' ghPath — many suites mock that module wholesale.
const ghPath = (): string =>
  process.platform === 'win32' ? String.raw`"C:\Program Files\GitHub CLI\gh.exe"` : 'gh';

/** Runs one shell command and returns its stdout (tests substitute gh). */
export type CommandRunner = (command: string, cwd: string) => Promise<string>;

const defaultRunner: CommandRunner = async (command, cwd) =>
  (await execAsync(command, { cwd, encoding: 'utf8' })).stdout;

/** Names in a `gh pr checks --json name` answer, or null when it is not one. */
function parseNames(stdout: string | undefined): string[] | null {
  if (!stdout?.trim()) return null;
  try {
    const rows: unknown = JSON.parse(stdout);
    if (!Array.isArray(rows)) return null;
    return rows.map((r) => (r as { name?: unknown }).name).filter((n) => typeof n === 'string');
  } catch {
    return null;
  }
}

/**
 * Names of the reported checks that the PR's repository requires.
 *
 * @param cwd - Checkout of the PR's repository / PR のリポジトリの作業ディレクトリ
 * @param prNumber - PR number / PR 番号
 * @param run - Command runner / コマンド実行関数
 * @returns The names, [] when the repository requires none, null when unreadable /
 *   必須の検査名。必須が無ければ空、読めなければ null
 */
export async function readRequiredCheckNames(
  cwd: string,
  prNumber: number,
  run: CommandRunner = defaultRunner,
): Promise<string[] | null> {
  try {
    return parseNames(await run(`${ghPath()} pr checks ${prNumber} --required --json name`, cwd));
  } catch (err) {
    // gh exits non-zero on red or pending checks but still prints the JSON.
    const { stdout, stderr } = err as { stdout?: string; stderr?: string };
    const names = parseNames(stdout);
    if (names) return names;
    if (/no required checks reported/i.test(stderr ?? '')) return [];
    log.warn({ err, prNumber }, "[auto-merge] Failed to read the repository's required checks");
    return null;
  }
}
