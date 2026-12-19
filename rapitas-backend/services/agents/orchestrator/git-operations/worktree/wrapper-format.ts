/**
 * WrapperFormat
 *
 * Formats the run-checked.cjs copy rapitas placed in a generated project's
 * worktree with that project's own prettier, so its whole-tree format check
 * does not fail on a file the agent cannot fix. Never touches a file the
 * project tracks or wrote itself. Not responsible for placing the copy.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../../../../../config/logger';
import { resolveExcludeFile } from '../core/git-exclude';
import { LINT_DISABLE_LINE, WRAPPER_RELATIVE_PATH } from './worktree-command-wrapper';

const logger = createLogger('wrapper-format');

/** One small file; a prettier that has not finished by now is stuck. */
const FORMAT_TIMEOUT_MS = 60_000;

/** What {@link formatRunCheckedWrapper} did. */
export type WrapperFormatResult = 'formatted' | 'skipped' | 'failed';

const hasLine = (path: string, line: string): boolean =>
  readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .some((l) => l.trim() === line);

/** Whether the copy carries both marks rapitas leaves when it places one. */
function placedByRapitas(worktreePath: string): boolean {
  const excludeFile = resolveExcludeFile(worktreePath);
  if (!excludeFile) return false;
  try {
    return (
      hasLine(excludeFile, WRAPPER_RELATIVE_PATH) &&
      hasLine(join(worktreePath, WRAPPER_RELATIVE_PATH), LINT_DISABLE_LINE)
    );
  } catch {
    // No exclude list or no copy: nothing of ours to format.
    return false;
  }
}

/** The CLI of the prettier installed in the worktree, or null without one. */
function prettierBin(worktreePath: string): string | null {
  const packageDir = join(worktreePath, 'node_modules', 'prettier');
  try {
    const { bin } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
    const entry = typeof bin === 'string' ? bin : bin?.prettier;
    return typeof entry === 'string' ? join(packageDir, entry) : null;
  } catch {
    return null;
  }
}

/**
 * Run the project's prettier over rapitas's untracked wrapper copy. Never throws.
 *
 * @param worktreePath - Prepared worktree / 準備済みの worktree
 * @param timeoutMs - Limit for each child process / 子プロセスの時間上限
 * @returns What was done / 実施内容
 */
export async function formatRunCheckedWrapper(
  worktreePath: string,
  timeoutMs: number = FORMAT_TIMEOUT_MS,
): Promise<WrapperFormatResult> {
  try {
    // NOTE: The file checks come first so most worktrees spawn nothing.
    const bin = prettierBin(worktreePath);
    if (!bin || !placedByRapitas(worktreePath)) return 'skipped';

    const run = promisify(execFile);
    const options = { cwd: worktreePath, timeout: timeoutMs, windowsHide: true };
    const tracked = await run('git', ['ls-files', '--', WRAPPER_RELATIVE_PATH], options);
    if (String(tracked.stdout).trim() !== '') return 'skipped';

    await run('node', [bin, '--write', WRAPPER_RELATIVE_PATH], options);
    return 'formatted';
  } catch (err) {
    logger.warn({ err, worktreePath }, '[preflight] could not format scripts/run-checked.cjs');
    return 'failed';
  }
}
