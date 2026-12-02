/**
 * plan-breadth-check
 *
 * Counts how many existing files each declared pattern covers (task 1679).
 * Pure functions only: listing files and acting on a violation live in the gate.
 */
import { matchesPattern, normalizePath } from '../plan-deviation/glob-match';

/** A pattern may cover at most this many existing files. */
export const MAX_FILES_PER_PATTERN = 30;

/** Upper bound on the variants one `{a,b}` pattern expands to. */
const MAX_BRACE_VARIANTS = 64;

/** One declared pattern that covers too many files. */
export interface BroadPattern {
  pattern: string;
  count: number;
}

/** Expand `{a,b}` groups; glob-match treats braces literally and would count 0. */
function expandBraces(pattern: string): string[] {
  const done: string[] = [];
  const queue = [pattern];
  while (queue.length > 0 && done.length < MAX_BRACE_VARIANTS) {
    const next = queue.shift() as string;
    const group = /\{([^{}]*,[^{}]*)\}/.exec(next);
    if (!group) {
      done.push(next);
      continue;
    }
    const head = next.slice(0, group.index);
    const tail = next.slice(group.index + group[0].length);
    for (const option of group[1].split(',').slice(0, MAX_BRACE_VARIANTS)) {
      queue.push(`${head}${option}${tail}`);
    }
  }
  return done;
}

const matchesAny = (file: string, patterns: string[]) =>
  patterns.some((p) => matchesPattern(file, p));

/**
 * Files covered by one declared item: counted from the repository root, and when
 * nothing matches there, as a path relative to each top directory (`services/**`
 * written for `rapitas-backend/services/**`).
 */
function countCovered(
  pattern: string,
  files: readonly string[],
  byTopDir: ReadonlyMap<string, string[]>,
  workDir?: string | null,
): number {
  const variants = expandBraces(pattern).map((v) =>
    normalizePath(normalizePath(v, workDir)).replace(/^\/+/, ''),
  );
  const fromRoot = files.filter((f) => matchesAny(f, variants)).length;
  if (fromRoot > 0) return fromRoot;
  let best = 0;
  for (const [top, group] of byTopDir) {
    const prefixed = variants.map((v) => `${top}/${v}`);
    best = Math.max(best, group.filter((f) => matchesAny(f, prefixed)).length);
  }
  return best;
}

/**
 * Declared patterns that cover more than {@link MAX_FILES_PER_PATTERN} files.
 *
 * @param patterns - Declared `files` entries / 宣言の files
 * @param files - Existing files, relative to the repository root / 既存ファイル一覧
 * @param workDir - Prefix removed from absolute patterns / 絶対パスから除く接頭辞
 * @returns One entry per offending pattern / 超過した宣言と件数
 */
export function findBroadPatterns(
  patterns: readonly string[],
  files: readonly string[],
  workDir?: string | null,
): BroadPattern[] {
  const byTopDir = new Map<string, string[]>();
  for (const file of files) {
    const slash = file.indexOf('/');
    if (slash <= 0) continue;
    const top = file.slice(0, slash);
    const group = byTopDir.get(top);
    if (group) group.push(file);
    else byTopDir.set(top, [file]);
  }
  return patterns
    .map((pattern) => ({ pattern, count: countCovered(pattern, files, byTopDir, workDir) }))
    .filter((entry) => entry.count > MAX_FILES_PER_PATTERN);
}
