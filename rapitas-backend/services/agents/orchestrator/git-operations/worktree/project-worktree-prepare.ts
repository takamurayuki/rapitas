/**
 * ProjectWorktreePrepare
 *
 * Gives a generated project's worktree the two things its repository cannot
 * supply yet: the root's lockfile, and local git excludes for the folders the
 * harness writes. Not responsible for dependencies or for rapitas worktrees.
 */

import { constants, existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createLogger } from '../../../../../config/logger';
import { appendExcludeBlock, resolveExcludeFile } from '../core/git-exclude';
import { VERIFICATION_LOGS_PATTERN } from './worktree-command-wrapper';

const logger = createLogger('project-worktree-prepare');

/**
 * Folders the harness and the checks create. A generated project ignores none
 * of them, so they counted as the agent's changes and moved the verification
 * fingerprint mid-run (task 1983, 2026-12-18).
 */
const HARNESS_PATTERNS: readonly string[] = [
  '.agent-pids/',
  '.worktrees/',
  VERIFICATION_LOGS_PATTERN,
  '.rapitas-verify-cache/',
  // Screenshots for the result check. One can show the operator's own browser (task 2050), and the
  // commit step's `git add -A` would put it in the project's PR.
  '.wf-screens/',
];

/** Same priority as `resolveInstallCommand`, so the lockfile the install used wins. */
const LOCKFILE_NAMES = ['pnpm-lock.yaml', 'bun.lock', 'yarn.lock', 'package-lock.json'] as const;

/**
 * Appends in flight per exclude file. The file is shared by every worktree of a
 * repository and the append reads before writing, so concurrent preparations
 * would duplicate lines.
 */
const appendsInFlight = new Map<string, Promise<void>>();

/**
 * Hide the harness folders from git through the repository's `info/exclude`.
 * The project's tracked `.gitignore` is left alone. Never throws.
 *
 * @param worktreePath - Worktree being prepared / 準備中の worktree
 * @param append - Injectable append step / テスト用の注入
 */
export async function excludeHarnessPaths(
  worktreePath: string,
  append: typeof appendExcludeBlock = appendExcludeBlock,
): Promise<void> {
  try {
    const excludeFile = resolveExcludeFile(worktreePath);
    if (!excludeFile) return;
    const previous = appendsInFlight.get(excludeFile) ?? Promise.resolve();
    const run = previous
      // The earlier caller reports its own failure; this append still runs.
      .catch(() => undefined)
      .then(async () => {
        await append(excludeFile, 'Folders rapitas writes while running agents.', HARNESS_PATTERNS);
      });
    appendsInFlight.set(excludeFile, run);
    await run;
  } catch (err) {
    logger.warn({ err, worktreePath }, '[preflight] could not exclude the harness folders');
  }
}

/** What {@link copyRootLockfile} did. */
export type LockfileCopyResult =
  | 'copied'
  | 'present'
  | 'no-root-lockfile'
  | 'not-a-worktree'
  | 'failed';

/**
 * Copy the project root's lockfile into a worktree that has none. The install
 * runs at the root, leaving the lockfile untracked there, and agents may not
 * install in a worktree to create one. Never throws.
 *
 * @param worktreePath - Worktree directly under `<root>/.worktrees` / `.worktrees` 直下の worktree
 * @param copy - Injectable file copy / テスト用の注入
 * @returns What was done / 実施内容
 */
export async function copyRootLockfile(
  worktreePath: string,
  copy: (source: string, destination: string, mode: number) => Promise<void> = (s, d, m) =>
    fsPromises.copyFile(s, d, m),
): Promise<LockfileCopyResult> {
  try {
    // NOTE: Deliberately stricter than projectRootOf, which matches `.worktrees`
    // anywhere in the path and would take rapitas's own root for a test folder
    // created inside one of its worktrees.
    const parent = dirname(worktreePath);
    if (basename(parent) !== '.worktrees') return 'not-a-worktree';
    const root = dirname(parent);

    const lockfile = LOCKFILE_NAMES.find((name) => existsSync(join(root, name)));
    if (!lockfile) {
      logger.info({ root }, '[preflight] no lockfile at the project root; nothing to copy');
      return 'no-root-lockfile';
    }
    // Any of the names: two kinds of lockfile must not end up side by side.
    if (LOCKFILE_NAMES.some((name) => existsSync(join(worktreePath, name)))) return 'present';

    try {
      await copy(join(root, lockfile), join(worktreePath, lockfile), constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'present';
      throw err;
    }
    return 'copied';
  } catch (err) {
    logger.warn({ err, worktreePath }, '[preflight] could not copy the root lockfile');
    return 'failed';
  }
}
