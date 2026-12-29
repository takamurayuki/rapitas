/**
 * concern-review-snapshot
 *
 * Records what the lines a review finding cites looked like when it was filed,
 * and tells whether a later version of that file still holds them. Not
 * responsible for deciding what happens to the concern
 * (auto-run/origin-resolved-staleness.ts).
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '../../config/logger';

const log = createLogger('memory:concern-review-snapshot');

const MAX_CITED_CHARS = 2000;
const MAX_FILE_CHARS = 200_000;
const TAG_SHAPE = /^cite:([0-9a-f]{64}):(\d+):(.+)$/;
/** `:line` or `:start-end` right after the path. */
const LINE_SHAPE = /^:(\d+)(?:-(\d+))?(?![\w-])/;

/** A parsed citation tag. */
export interface Citation {
  hash: string;
  length: number;
  /** Repo-relative path with forward slashes. / リポジトリ相対パス */
  path: string;
}

/** Injectable lookups for tests. */
export interface SnapshotDeps {
  worktreeOf: (taskId: number) => Promise<string | null>;
}

const defaultDeps: SnapshotDeps = {
  worktreeOf: async (taskId) => {
    const { resolveLatestSessionWorktree } = await import('../agents/agent-session-resolver');
    return (await resolveLatestSessionWorktree(taskId))?.worktreePath ?? null;
  },
};

// Whitespace and commas are dropped so that the formatter run at commit time
// (indentation, line wrapping, trailing commas) does not read as a fix.
const normalize = (text: string): string => text.replace(/[\s,]/g, '');
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Content of a regular file, or null when there is none at the path. */
function readIfFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    // A UTF-8 character takes at most 4 bytes; anything larger is over the limit.
    if (!stat.isFile() || stat.size > MAX_FILE_CHARS * 4) return null;
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** The one file the path names, at the root or one directory below it. */
function findFile(root: string, path: string): { path: string; content: string } | null {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
    .map((e) => `${e.name}/`);
  const found = ['', ...dirs].flatMap((dir) => {
    const content = readIfFile(join(root, dir, path));
    return content === null ? [] : [{ path: `${dir}${path}`, content }];
  });
  // Two files of the same name cannot be told apart: guessing could close a live finding.
  return found.length === 1 ? found[0] : null;
}

/**
 * Build the citation tag for a finding whose location starts with `path:line`
 * or `path:start-end`. Never throws: filing must not depend on it.
 *
 * @param originTaskId - Task whose review cited the lines. / 元のタスク
 * @param location - `Concern.location`. / 懸念の場所
 * @param deps - Test overrides. / テスト用差し替え
 * @returns `cite:<sha256>:<length>:<path>`, or null when nothing can be recorded. / タグ、作れなければ null
 */
export async function captureCitationTag(
  originTaskId: number,
  location: string | null | undefined,
  deps: Partial<SnapshotDeps> = {},
): Promise<string | null> {
  const d: SnapshotDeps = { ...defaultDeps, ...deps };
  try {
    const { pathOfLocation } = await import('../workflow/auto-run/concern-location-staleness');
    const path = pathOfLocation(location);
    if (!path) return null;
    // NOTE: pathOfLocation only swaps separators, so the path's length is unchanged.
    const lines = LINE_SHAPE.exec((location ?? '').trim().slice(path.length));
    if (!lines) return null;
    const start = Number(lines[1]);
    const end = Number(lines[2] ?? lines[1]);
    const worktree = await d.worktreeOf(originTaskId);
    if (!worktree) return null;
    const file = findFile(worktree, path);
    if (!file || file.content.length > MAX_FILE_CHARS) return null;
    const all = file.content.split('\n');
    if (all[all.length - 1] === '') all.pop();
    if (start < 1 || end < start || end > all.length) return null;
    const cited = normalize(all.slice(start - 1, end).join('\n'));
    if (cited.length === 0 || cited.length > MAX_CITED_CHARS) return null;
    return `cite:${digest(cited)}:${cited.length}:${file.path}`;
  } catch (err) {
    log.warn({ err, originTaskId, location }, '[concern-snapshot] could not record the citation');
    return null;
  }
}

/**
 * Read a citation tag.
 *
 * @param tag - One concern tag. / 懸念のタグ
 * @returns Its parts, or null when it is not a citation tag. / 内訳、違う形なら null
 */
export function parseCitationTag(tag: string): Citation | null {
  const m = TAG_SHAPE.exec(tag);
  return m ? { hash: m[1], length: Number(m[2]), path: m[3] } : null;
}

/**
 * Whether the cited content still appears anywhere in the file.
 *
 * @param tag - Citation tag recorded at filing. / 起票時のタグ
 * @param content - Later content of the cited file. / 後の版の内容
 * @returns true = still there, false = gone, null = cannot be decided. / ある / 無い / 判定不能
 */
export function matchesCitation(tag: string, content: string): boolean | null {
  const cite = parseCitationTag(tag);
  if (!cite || cite.length < 1 || cite.length > MAX_CITED_CHARS) return null;
  if (content.length > MAX_FILE_CHARS) return null;
  const text = normalize(content);
  for (let i = 0; i + cite.length <= text.length; i += 1) {
    if (digest(text.slice(i, i + cite.length)) === cite.hash) return true;
  }
  return false;
}
