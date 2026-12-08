/**
 * protected-declaration-scope
 *
 * How far one written path reaches into the protected paths: whether it covers
 * them as a glob or parent directory, and whether it names a single file.
 * Pure predicates only — reading plans lives in protected-plan-paths.
 */
import { matchesAnyPattern, normalizePath } from './plan-deviation/glob-match';

/** What a glob or parent directory is compared against. */
const TARGETS = [
  'services/agents/verification/',
  '.github/workflows/',
  '.husky/',
  'prisma/schema/',
  'services/workflow/completion-gate',
  'services/workflow/phase-output-validator',
  'services/workflow/verify-self-repair',
  'services/workflow/phase-critic',
  'scripts/pre-commit-check',
  'scripts/auto-fix-commit',
  'scripts/primary-guard-hook',
];

// Both forms, so `rapitas-backend` and `rapitas-*/services/**` reach the targets.
const COMPARED = TARGETS.flatMap((target) => [target, `rapitas-backend/${target}`]);

const GLOB_RE = /[*?{]/;
/** Git hooks are the protected files that carry no extension; `_` is a directory. */
const HOOK_FILE_RE = /(^|\/)\.husky\/(?!_$)[^/]+$/;
const EXTENSION_RE = /^.+\.[^.]+$/;

/** The boundary the tamper check matches with: `/` separators, no leading `/`. */
const bounded = (path: string) => normalizePath(path).replace(/^\/+/, '');

/**
 * Whether a glob, or a directory written with a trailing `/`, could cover a
 * protected target.
 *
 * @param raw - Path as written. / 書かれたパス
 * @returns True when it may reach a protected target. / 保護対象を覆い得るか
 */
export function coversProtectedTarget(raw: string): boolean {
  const path = bounded(raw);
  // 裸の ** も階層をまたぐため、スラッシュのない再帰 glob を除外しない。
  if (!path.includes('/') && !path.includes('**')) return false;
  if (!(GLOB_RE.test(path) || path.endsWith('/'))) return false;
  const prefix = path.split(GLOB_RE)[0];
  return COMPARED.some((target) => target.startsWith(prefix));
}

/**
 * Whether a literal path is a directory above a protected target, with or
 * without a trailing `/`. Only for declaration entries: in prose, a word such
 * as `prisma` is not a statement of what changes.
 *
 * @param raw - Declared entry. / 宣言の項目
 * @returns True when the tamper check would let it cover a target. / 親なら true
 */
export function isParentOfProtectedTarget(raw: string): boolean {
  const path = bounded(raw);
  if (GLOB_RE.test(path)) return false;
  return COMPARED.some((target) => matchesAnyPattern(target, [path]));
}

/**
 * Whether a declared entry names exactly one file, as opposed to a glob or a
 * directory.
 *
 * @param raw - Declared entry. / 宣言の項目
 * @returns True for a single file. / 1ファイルの名指しなら true
 */
export function namesOneFile(raw: string): boolean {
  const path = bounded(raw);
  if (GLOB_RE.test(path) || path.endsWith('/')) return false;
  return EXTENSION_RE.test(path.slice(path.lastIndexOf('/') + 1)) || HOOK_FILE_RE.test(path);
}
