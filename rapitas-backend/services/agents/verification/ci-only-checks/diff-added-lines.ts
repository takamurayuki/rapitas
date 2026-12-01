/**
 * ci-only-checks/diff-added-lines
 *
 * Copies what the worktree adds but has not committed — added lines of
 * `git diff HEAD` and whole untracked files — into a directory, keeping each
 * relative path and line number, so a scanner can read only the change
 * (task 1686). Not responsible for scanning.
 */
import { copyFileSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { observeCommand } from '../command-evidence';
import { runCmd, type CmdResult, type RunCmdOptions } from '../verify-command-runner';
import { spawnLowPriority } from '../../process-priority';

/**
 * runCmd without a shell: every argument reaches the program unchanged.
 *
 * @param file - Executable resolved from PATH / PATH から解決する実行ファイル
 * @param args - Arguments / 引数
 * @param cwd - Working directory / 作業ディレクトリ
 * @param options - runCmd options plus an env for the child / runCmd のオプションと子の env
 * @returns Exit code and output / 終了コードと出力
 */
export function runArgv(
  file: string,
  args: string[],
  cwd: string,
  options: Pick<RunCmdOptions, 'heavy' | 'timeoutMs'> & { env?: NodeJS.ProcessEnv } = {},
): Promise<CmdResult> {
  const { env, ...rest } = options;
  const label = `${file} ${args[0] ?? ''}`;
  return runCmd(label, cwd, {
    ...rest,
    spawn: (_command, spawnOptions) => {
      const opts = { ...spawnOptions, shell: false, ...(env ? { env } : {}) };
      const child = spawnLowPriority(file, args, opts, 'RAPITAS_VERIFY_QUIET');
      observeCommand(label, opts, child);
      return child;
    },
  });
}

async function git(workdir: string, args: string[]): Promise<string> {
  const res = await runArgv('git', ['-c', 'core.quotePath=false', ...args], workdir);
  if (res.code !== 0 || res.failure) throw new Error(`git ${args[0]} failed (code ${res.code})`);
  return res.stdout;
}

/** Path of a `+++` header line, or null for /dev/null. */
function headerPath(raw: string): string | null {
  let path = raw.replace(/\t.*$/, '').replace(/\r$/, '');
  // git still C-quotes quotes, backslashes and control characters.
  if (path.startsWith('"')) path = JSON.parse(path) as string;
  return path === '/dev/null' ? null : path.replace(/^b\//, '');
}

/** Added lines per file, placed at their line numbers (other lines stay empty). */
function parseAddedLines(diff: string): Map<string, string[]> {
  const files = new Map<string, string[]>();
  let path: string | null = null;
  let inHeader = false;
  let line = 0;
  for (const text of diff.split('\n')) {
    // A conflicted file has a combined diff this parser cannot read.
    if (text.startsWith('diff --cc ')) throw new Error('unmerged file in the worktree');
    if (text.startsWith('diff --git ')) {
      path = null;
      inHeader = true;
      continue;
    }
    if (inHeader && text.startsWith('+++ ')) {
      path = headerPath(text.slice(4));
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk) {
      inHeader = false;
      line = Number(hunk[1]);
      continue;
    }
    if (inHeader || !path || !text.startsWith('+')) continue;
    const lines = files.get(path) ?? [];
    lines[line - 1] = text.slice(1);
    files.set(path, lines);
    line++;
  }
  return files;
}

/**
 * Write the uncommitted additions and untracked files into `destDir`.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param destDir - Empty directory to fill / 書き出し先の空ディレクトリ
 * @returns Number of files written / 書き出したファイル数
 * @throws {Error} When git or a file read fails / git かファイルの読み取りに失敗した場合
 */
export async function stageAddedLines(workdir: string, destDir: string): Promise<number> {
  const target = (rel: string) => {
    mkdirSync(dirname(join(destDir, rel)), { recursive: true });
    return join(destDir, rel);
  };
  const diff = await git(workdir, [
    'diff',
    'HEAD',
    '-U0',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--diff-filter=ACMR',
  ]);
  let count = 0;
  for (const [rel, lines] of parseAddedLines(diff)) {
    writeFileSync(target(rel), lines.join('\n'));
    count++;
  }
  const untracked = await git(workdir, ['ls-files', '--others', '--exclude-standard', '-z']);
  for (const rel of untracked.split('\0').filter(Boolean)) {
    // Symlinks and nested repositories are not file content of this change.
    if (!lstatSync(join(workdir, rel)).isFile()) continue;
    copyFileSync(join(workdir, rel), target(rel));
    count++;
  }
  return count;
}
