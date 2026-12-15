/**
 * Conflict relocation
 *
 * Pure helpers that move the task's hunks from a file the base branch deleted
 * or split into the file(s) that now hold that code. A hunk is placed only when
 * its pre-image occurs exactly once across all candidates.
 * Not responsible for running git or writing files (resolve-strategies.ts).
 */

/** One hunk of the task's diff: the lines before and after the task's edit. */
export interface Hunk {
  pre: string[];
  post: string[];
}

/** A planned replacement of `len` lines at `start` (LF-normalized line index). */
export interface Edit {
  start: number;
  len: number;
  post: string[];
}

/** Outcome of {@link planRelocation}. */
export type RelocationPlan =
  | { ok: true; edits: Map<string, Edit[]> }
  | { ok: false; reason: string };

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * Split a unified diff of ONE file into hunks.
 *
 * @param diff - Output of `git diff -U3 <a> <b> -- <file>` / unified diff
 * @returns Hunks in file order / ハンク一覧
 */
export function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let cur: Hunk | null = null;
  for (const raw of diff.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (HUNK_HEADER.test(line)) {
      cur = { pre: [], post: [] };
      hunks.push(cur);
      continue;
    }
    if (!cur || line.startsWith('\\')) continue;
    const mark = line[0];
    const body = line.slice(1);
    if (mark === '-') cur.pre.push(body);
    else if (mark === '+') cur.post.push(body);
    else if (mark === ' ' || line === '') {
      // An empty line inside a hunk is an empty context line whose space was trimmed.
      cur.pre.push(body);
      cur.post.push(body);
    }
  }
  return hunks;
}

/**
 * Split text into LF-normalized lines.
 *
 * @param text - File content / 内容
 * @returns Lines (a trailing newline yields a final empty element) / 行
 */
export function toLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').split('\n');
}

function findAll(lines: string[], pre: string[]): number[] {
  const hits: number[] = [];
  for (let i = 0; i + pre.length <= lines.length; i++) {
    if (pre.every((p, k) => lines[i + k] === p)) hits.push(i);
  }
  return hits;
}

/**
 * Decide where every hunk goes. Fails (placing nothing) when any pre-image is
 * missing, ambiguous across candidates, or when two edits overlap.
 *
 * @param hunks - Task hunks from the deleted/split file(s) / 移すハンク
 * @param candidates - Candidate path → content / 候補ファイルの内容
 * @returns Edits per candidate, or the reason nothing can be placed / 計画
 */
export function planRelocation(hunks: Hunk[], candidates: Map<string, string>): RelocationPlan {
  if (hunks.length === 0) return { ok: false, reason: 'no hunks to move' };
  const lines = new Map([...candidates].map(([p, t]) => [p, toLines(t)] as const));
  const edits = new Map<string, Edit[]>();
  for (const h of hunks) {
    if (h.pre.length === 0) return { ok: false, reason: 'hunk has no pre-image' };
    const hits: Array<[string, number]> = [];
    for (const [path, ls] of lines) for (const i of findAll(ls, h.pre)) hits.push([path, i]);
    if (hits.length === 0) return { ok: false, reason: 'hunk pre-image not found' };
    if (hits.length > 1) return { ok: false, reason: 'hunk pre-image matches several places' };
    const [path, start] = hits[0];
    const list = edits.get(path) ?? [];
    list.push({ start, len: h.pre.length, post: h.post });
    edits.set(path, list);
  }
  for (const list of edits.values()) {
    const sorted = [...list].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start < sorted[i - 1].start + sorted[i - 1].len) {
        return { ok: false, reason: 'edits overlap' };
      }
    }
  }
  return { ok: true, edits };
}

/**
 * Apply planned edits and restore the file's original line endings.
 *
 * @param text - Original candidate content / 元の内容
 * @param edits - Non-overlapping edits / 編集
 * @returns New content / 新しい内容
 */
export function applyEdits(text: string, edits: Edit[]): string {
  const lines = toLines(text);
  for (const e of [...edits].sort((a, b) => b.start - a.start)) {
    lines.splice(e.start, e.len, ...e.post);
  }
  const out = lines.join('\n');
  return text.includes('\r\n') ? out.replace(/\n/g, '\r\n') : out;
}
