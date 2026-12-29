/**
 * screen-result-diff
 *
 * Reads the code diff the result check shows when a task changed no screen file (#2311), or
 * when its Flutter screen could not be captured (#2346): the diff from the task's fork point,
 * plus the untracked files. Read-only.
 * Not responsible for HTTP (routes/workflow/screen-result-diff.routes.ts).
 */
import { execFile } from 'node:child_process';
import { checkScreenDiff } from './screen-diff-check';

/** Lines of the diff sent to the screen; the rest are only counted. */
export const MAX_DIFF_LINES = 3000;

/** What the diff window answers. */
export interface ScreenResultDiff {
  files: string[];
  diff: string;
  truncatedLines: number;
}

const DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'];

// NOTE: An argument array, never a shell string: file names come from the worktree.
function git(dir: string, args: string[], okCodes: number[] = [0]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', ...args],
      { cwd: dir, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        const code = err ? err.code : 0;
        if (typeof code === 'number' && okCodes.includes(code)) resolve(stdout);
        else reject(err);
      },
    );
  });
}

const paths = (stdout: string) => stdout.split('\0').filter(Boolean);

// A trailing slash is a nested repository; `.wf-` entries are rapitas' own work files, which a
// target project does not necessarily ignore.
const isTaskFile = (file: string) =>
  !file.endsWith('/') && !file.split('/').some((part) => part.startsWith('.wf-'));

/**
 * The task's diff, committed or not.
 *
 * @param taskId - Task / タスク
 * @returns Files and the first {@link MAX_DIFF_LINES} lines, or null when there is no readable
 *   directory / ファイルと差分の先頭。読める作業ディレクトリが無ければ null
 * @throws {Error} When git fails, times out or outputs too much / git の失敗・時間切れ・出力超過
 */
export async function readScreenResultDiff(taskId: number): Promise<ScreenResultDiff | null> {
  const checked = await checkScreenDiff(taskId);
  if (!('dir' in checked) || !checked.dir || !checked.base) return null;
  const { dir, base } = checked;
  const tracked = paths(await git(dir, ['diff', base, '--name-only', '--no-renames', '-z', '--']));
  const untracked = paths(
    await git(dir, ['ls-files', '--others', '--exclude-standard', '-z']),
  ).filter(isTaskFile);
  const parts = [await git(dir, ['diff', base, ...DIFF_FLAGS, '--'])];
  for (const file of untracked) {
    // `--no-index` exits 1 when the files differ, which is the expected case.
    parts.push(
      await git(dir, ['diff', '--no-index', ...DIFF_FLAGS, '--', '/dev/null', file], [0, 1]),
    );
  }
  const text = parts.join('').replace(/\n$/, '');
  const lines = text === '' ? [] : text.split('\n');
  return {
    files: [...new Set([...tracked, ...untracked])],
    diff: lines.slice(0, MAX_DIFF_LINES).join('\n'),
    truncatedLines: Math.max(0, lines.length - MAX_DIFF_LINES),
  };
}
