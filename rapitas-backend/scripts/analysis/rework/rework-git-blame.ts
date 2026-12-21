/**
 * rework-git-blame
 *
 * Read-only git access for the line-level rework count: which old-side line
 * ranges a fix rewrote and which commits last wrote them. Unlike rework-git,
 * a failed `git blame` does not throw; it is counted so the report can show it.
 * Never fetches, commits or writes.
 */
import { spawnSync } from 'node:child_process';
import type { GitCommit } from './rework-types';

/** One hunk's old-side range and the commits that wrote those lines. */
export interface BlamedHunk {
  /** Path in the fix's parent. */
  path: string;
  /** Inclusive 1-based old-side line range. */
  start: number;
  end: number;
  /** Hashes `git blame` attributes the lines to. */
  hashes: Set<string>;
}

/** Blame result of one fix commit. */
export interface FixBlame {
  hunks: BlamedHunk[];
  /** Blame calls (old path) that failed. */
  failures: number;
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

// NOTE: --literal-pathspecs keeps names with glob characters from being read as patterns.
function tryGit(repo: string, args: string[]): GitResult {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', '--literal-pathspecs', ...args], {
    cwd: repo,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw new Error(`git failed to start: ${r.error.message}`);
  return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function mustGit(repo: string, args: string[]): string {
  const r = tryGit(repo, args);
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.stderr.trim() || 'non-zero exit'}`);
  return r.stdout;
}

const topLevelCache = new Map<string, string>();

function topLevel(repo: string): string {
  let top = topLevelCache.get(repo);
  if (!top) {
    top = mustGit(repo, ['rev-parse', '--show-toplevel']).trim();
    topLevelCache.set(repo, top);
  }
  return top;
}

// NOTE: Only the structured `@@ -a[,b] +c[,d] @@` header is read; a content line always starts with +, - or a space.
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;
// NOTE: A porcelain group header is `<40 hex> <orig line> <final line> [<count>]`; content lines start with a tab.
const BLAME_HEADER_RE = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/;

/**
 * Reads the old-side line ranges of every hunk that deletes or changes lines.
 *
 * @param diff - Output of `git diff -U0` / 差分
 * @returns Inclusive ranges; hunks with 0 old lines (pure additions) are dropped
 */
export function parseOldRanges(diff: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const line of diff.replace(/\r/g, '').split('\n')) {
    const m = HUNK_HEADER_RE.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) ranges.push([start, start + count - 1]);
  }
  return ranges;
}

/**
 * Maps final line numbers to the commit `git blame --porcelain` names for them.
 *
 * @param porcelain - Blame output / blame の出力
 */
export function parseBlameOwners(porcelain: string): Map<number, string> {
  const owners = new Map<number, string>();
  for (const line of porcelain.replace(/\r/g, '').split('\n')) {
    const m = BLAME_HEADER_RE.exec(line);
    if (m) owners.set(Number(m[2]), m[1]);
  }
  return owners;
}

/**
 * Blames the old side of every rewritten range of a fix, one blame call per old path.
 *
 * @param repo - Repository directory / リポジトリ
 * @param commit - The fix commit / 対象の fix
 * @param includePath - Filter on the old path (test, lockfile, docs are skipped) / 旧パスの絞り込み
 * @returns Hunks with their blamed hashes (empty when any blame failed) and the count of failed blame calls; a root commit yields nothing
 * @throws {Error} When listing the changed paths or the diff fails (not blame) / 差分の取得に失敗したとき
 */
export function blameFixHunks(
  repo: string,
  commit: GitCommit,
  includePath: (path: string) => boolean,
): FixBlame {
  const parent = commit.parents[0];
  if (!parent) return { hunks: [], failures: 0 };
  // NOTE: diff-tree prints top-level paths but diff/blame read paths relative to the cwd, so a
  // --repo inside a subdirectory would silently find nothing; run everything from the top.
  repo = topLevel(repo);

  const parts = mustGit(repo, ['diff-tree', '-r', '-M', '--name-status', '-z', parent, commit.hash])
    .split('\0')
    .filter((p) => p !== '');
  const hunks: BlamedHunk[] = [];
  let failures = 0;
  for (let i = 0; i < parts.length; ) {
    const status = parts[i];
    const rename = status.startsWith('R') || status.startsWith('C');
    const oldPath = parts[i + 1];
    const newPath = rename ? parts[i + 2] : oldPath;
    i += rename ? 3 : 2;
    // An added file has no old side to blame.
    if (status.startsWith('A') || !includePath(oldPath)) continue;

    const diff = mustGit(repo, ['diff', '-U0', '-M', parent, commit.hash, '--', oldPath, newPath]);
    const ranges = parseOldRanges(diff);
    if (ranges.length === 0) continue;

    const blame = tryGit(repo, [
      'blame',
      '--porcelain',
      ...ranges.flatMap(([a, b]) => ['-L', `${a},${b}`]),
      parent,
      '--',
      oldPath,
    ]);
    if (!blame.ok) {
      failures += 1;
      continue;
    }
    const owners = parseBlameOwners(blame.stdout);
    for (const [start, end] of ranges) {
      const hashes = new Set<string>();
      for (let n = start; n <= end; n++) {
        const h = owners.get(n);
        if (h) hashes.add(h);
      }
      hunks.push({ path: oldPath, start, end, hashes });
    }
  }
  // A failed blame drops the whole commit: its other paths must not produce a hit either.
  return { hunks: failures > 0 ? [] : hunks, failures };
}
