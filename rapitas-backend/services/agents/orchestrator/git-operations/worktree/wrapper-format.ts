/**
 * WrapperFormat
 *
 * Formats the run-checked.cjs copy (and its dependencies) rapitas placed in a
 * generated project's worktree with that project's own prettier, so its whole-tree format check
 * does not fail on a file the agent cannot fix. Never touches a file the
 * project tracks or wrote itself. Not responsible for placing the copy.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../../../../../config/logger';
import { resolveExcludeFile } from '../core/git-exclude';
import {
  defaultWrapperSource,
  LINT_DISABLE_LINE,
  WRAPPER_RELATIVE_PATH,
} from './worktree-command-wrapper';
import { collectWrapperDependencies } from './wrapper-dependencies';

const logger = createLogger('wrapper-format');

/** A few small files; a prettier that has not finished by now is stuck. */
const FORMAT_TIMEOUT_MS = 60_000;

/** What {@link formatRunCheckedWrapper} did. */
export type WrapperFormatResult = 'formatted' | 'skipped' | 'failed';

const hasLine = (path: string, line: string): boolean =>
  readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .some((l) => l.trim() === line);

/** Whether a copy carries both marks rapitas leaves when it places one. */
function placedByRapitas(worktreePath: string, relPath: string = WRAPPER_RELATIVE_PATH): boolean {
  const excludeFile = resolveExcludeFile(worktreePath);
  if (!excludeFile) return false;
  try {
    return hasLine(excludeFile, relPath) && hasLine(join(worktreePath, relPath), LINT_DISABLE_LINE);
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
 * Run the project's prettier over rapitas's untracked copies. Never throws.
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

    const source = defaultWrapperSource(import.meta.dir);
    const marked = (await collectWrapperDependencies(source))
      .map((dependency) => `scripts/${dependency}`)
      .filter((relPath) => placedByRapitas(worktreePath, relPath));
    let dependencies: string[] = [];
    if (marked.length > 0) {
      const listed = await run('git', ['ls-files', '-z', '--', ...marked], options);
      const own = new Set(String(listed.stdout).split('\0'));
      dependencies = marked.filter((relPath) => !own.has(relPath));
    }

    await run('node', [bin, '--write', WRAPPER_RELATIVE_PATH, ...dependencies], options);
    return 'formatted';
  } catch (err) {
    logger.warn({ err, worktreePath }, '[preflight] could not format scripts/run-checked.cjs');
    return 'failed';
  }
}
