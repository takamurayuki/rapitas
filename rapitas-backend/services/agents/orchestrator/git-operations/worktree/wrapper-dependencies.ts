/**
 * WrapperDependencies
 *
 * Lists the files rapitas's run-checked.cjs requires, decides whether a copy in
 * a worktree is rapitas's own, and places the missing ones beside the wrapper.
 * Not responsible for placing the wrapper itself or for formatting the copies.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../../../../../config/logger';
import { resolveExcludeFile } from '../core/git-exclude';

const logger = createLogger('wrapper-dependencies');

/** First line rapitas adds to its copy; also how the copy is recognised later. */
export const LINT_DISABLE_LINE = '/* eslint-disable */';

/** Directory of the wrapper inside a worktree. */
const WRAPPER_DIR = 'scripts';

/** A relative `require`, single or double quoted (prettier may rewrite quotes). */
const RELATIVE_REQUIRE = /require\(\s*(['"])(\.\.?\/[^'"]+)\1\s*\)/g;

/**
 * Put `/* eslint-disable *\/` at the top of a copy, after a shebang line.
 *
 * NOTE: The git exclude hides the copy from commits but not from the
 * project's `eslint .`. TempoRaid task 1347's `pnpm lint` failed with four
 * errors, all `require()` in this CommonJS wrapper inside an ESM project, and
 * the implementer stopped to ask (2026-11-23). The wrapper is rapitas's
 * tooling, so the project's lint has nothing to say about it.
 *
 * @param content - Source text / コピー元の内容
 * @returns Text of the copy / コピーの内容
 */
export function withLintDisabled(content: string): string {
  const header = `${LINT_DISABLE_LINE}\n`;
  if (!content.startsWith('#!')) return header + content;
  const end = content.indexOf('\n');
  if (end === -1) return `${content}\n${header}`;
  return content.slice(0, end + 1) + header + content.slice(end + 1);
}

/**
 * Follow the wrapper's relative `require` calls, so a require added later is
 * shipped without anyone updating a list.
 *
 * @param source - rapitas's wrapper / rapitas 同梱のラッパー
 * @returns Paths relative to the wrapper's directory, `/` separated / ラッパーのディレクトリからの相対パス
 */
export async function collectWrapperDependencies(source: string): Promise<string[]> {
  const base = dirname(source);
  const seen = new Set<string>([resolve(source)]);
  const queue = [resolve(source)];
  const found: string[] = [];
  for (let next = 0; next < queue.length; next++) {
    const file = queue[next];
    let content: string;
    try {
      content = await fsPromises.readFile(file, 'utf8');
    } catch (err) {
      logger.warn({ err, file }, '[preflight] could not read a wrapper dependency');
      continue;
    }
    if (next > 0) found.push(relative(base, file).replace(/\\/g, '/'));
    for (const match of content.matchAll(RELATIVE_REQUIRE)) {
      const target = resolve(dirname(file), match[2]);
      if (seen.has(target)) continue;
      seen.add(target);
      const rel = relative(base, target);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        logger.warn({ target }, '[preflight] wrapper dependency is outside scripts/');
        continue;
      }
      queue.push(target);
    }
  }
  return found;
}

/** Paths git already tracks; empty when git cannot say. */
async function trackedPaths(worktreePath: string, paths: readonly string[]): Promise<Set<string>> {
  try {
    const { stdout } = await promisify(execFile)('git', ['ls-files', '-z', '--', ...paths], {
      cwd: worktreePath,
      windowsHide: true,
    });
    return new Set(String(stdout).split('\0').filter(Boolean));
  } catch {
    // NOTE: Treated as untracked; the content or the two marks are still required.
    return new Set();
  }
}

/** Lines of the repository's local exclude list; empty when there is none. */
async function excludeLines(worktreePath: string): Promise<Set<string>> {
  const file = resolveExcludeFile(worktreePath);
  if (!file) return new Set();
  const text = await fsPromises.readFile(file, 'utf8').catch(() => '');
  return new Set(text.split(/\r?\n/).map((l) => l.trim()));
}

/** Whether a file already in the worktree is a copy rapitas placed. */
export type OwnCopyCheck = (relPath: string, actual: string, expected: string) => boolean;

/**
 * Build the ownership check: untracked, and either identical to what would be
 * written or carrying both marks (exclude line and lint line, which survive
 * the formatting that changes the content).
 *
 * @param worktreePath - Worktree root / worktree のルート
 * @param paths - Worktree-relative paths that will be judged / 判定対象の相対パス
 * @returns The check / 判定関数
 */
export async function createOwnCopyCheck(
  worktreePath: string,
  paths: readonly string[],
): Promise<OwnCopyCheck> {
  // NOTE: A fresh worktree has none of them, so nothing is spawned for it.
  const tracked = paths.some((p) => existsSync(join(worktreePath, p)))
    ? await trackedPaths(worktreePath, paths)
    : new Set<string>();
  const excluded = await excludeLines(worktreePath);
  return (relPath, actual, expected) =>
    !tracked.has(relPath) &&
    (actual === expected ||
      (excluded.has(relPath) && actual.split(/\r?\n/).some((l) => l.trim() === LINT_DISABLE_LINE)));
}

/**
 * Place each missing dependency. A file that is not rapitas's stays as it is.
 * Never throws: one failing file must not stop the worktree preparation.
 *
 * @param worktreePath - Worktree root / worktree のルート
 * @param source - rapitas's wrapper / rapitas 同梱のラッパー
 * @param dependencies - From {@link collectWrapperDependencies} / 依存の相対パス
 * @param isOwn - Ownership check / 所有の判定
 * @returns `scripts/...` paths that are rapitas's copies / rapitas のコピーであるパス
 */
export async function placeWrapperDependencies(
  worktreePath: string,
  source: string,
  dependencies: readonly string[],
  isOwn: OwnCopyCheck,
): Promise<string[]> {
  const placed: string[] = [];
  for (const dependency of dependencies) {
    const relPath = `${WRAPPER_DIR}/${dependency}`;
    const destination = join(worktreePath, relPath);
    try {
      const expected = withLintDisabled(
        await fsPromises.readFile(join(dirname(source), dependency), 'utf8'),
      );
      await fsPromises.mkdir(dirname(destination), { recursive: true });
      try {
        await fsPromises.writeFile(destination, expected, { encoding: 'utf8', flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const actual = await fsPromises.readFile(destination, 'utf8');
        if (!isOwn(relPath, actual, expected)) {
          logger.warn(
            { worktreePath, path: relPath },
            `[preflight] kept the project's ${relPath}; run-checked.cjs may not work`,
          );
          continue;
        }
      }
      placed.push(relPath);
    } catch (err) {
      logger.warn({ err, worktreePath, path: relPath }, `[preflight] could not place ${relPath}`);
    }
  }
  return placed;
}
