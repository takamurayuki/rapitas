/**
 * NoteLexicalIndex
 *
 * The character-bigram / IDF index ラピ's note recall searches (nav78 design
 * §2.3 索引). One index per workspace — the NULL partition has its own — and
 * each is built only from that workspace's notes, read with an explicit
 * `workspaceId` condition. The IDF formula, the bigram encoding and the
 * coverage score are the knowledge recall's (memory/recall/lexical-index):
 * its pure functions are reused, its index is not (numeric ids, one index for
 * the whole process, no workspace split).
 *
 * Kept in a TTL cache and built asynchronously: a request that finds no ready
 * index starts a build and gets none, so it is answered without keyword
 * candidates rather than waiting. A note save, delete or move drops the
 * workspace's index (invalidateNoteLexicalIndex); a missed drop heals at TTL.
 *
 * Not responsible for choosing what the model is given — see
 * services/ai/copilot-note-memory.ts.
 */
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { toBigramCodes } from '../../memory/recall/lexical-index';
import { NOTE_INDEX_TTL_MS } from '../../ai/copilot-note-memory-config';
import { isLegacyEditorHtml } from '../note-content-kind';

const log = createLogger('notes:memory:lexical-index');

/** A note as the index reads it. */
export interface NoteIndexRow {
  id: string;
  title: string;
  content: string;
  version: string | null;
  updatedAt: Date;
  themeId: number | null;
  categoryId?: number | null;
  folderId?: number | null;
}

/** One indexed note. */
export interface NoteIndexDoc {
  id: string;
  /** Sorted unique bigram codes of the whole title and body (never truncated). */
  codes: Int32Array;
  /** The version mark the codes were made from (see versionMark). */
  mark: string;
  updatedAt: number;
  /**
   * The placement columns, for the same-theme bonus. The bonus reads them
   * through describePlacement (copilot-note-scoring themeBonus), never as a
   * bare column comparison.
   */
  themeId: number | null;
  categoryId: number | null;
  folderId: number | null;
  /** False for legacy editor HTML and empty bodies (§2.3 step 3). */
  eligible: boolean;
}

/** One workspace's index. */
export interface NoteLexicalIndex {
  docs: NoteIndexDoc[];
  /** bigram code → idf. */
  idf: Map<number, number>;
  /** idf of a bigram no document has. */
  unseenIdf: number;
  builtAt: number;
}

/**
 * The mark a note's indexed text is compared by: the server-written `version`,
 * or `updatedAt` on rows that have none (§2.3 step 6 (b)).
 *
 * @param row - The note's version and update time / 版と更新日時
 * @returns A string that changes whenever the indexed text may have / 版の印
 */
export function versionMark(row: { version: string | null; updatedAt: Date }): string {
  return row.version ? `v:${row.version}` : `u:${row.updatedAt.getTime()}`;
}

/**
 * Whether a body can be passed to the model at all (§2.3 step 3).
 *
 * @param content - The note body / ノート本文
 * @returns false for legacy editor HTML and blank bodies / 旧 HTML・空なら false
 */
export function isPassableContent(content: string): boolean {
  return content.trim() !== '' && !isLegacyEditorHtml(content);
}

/** The document text: title and body whole (only the query is truncated). */
export function noteDocCodes(title: string, content: string): Int32Array {
  return toBigramCodes(`${title}\n${content}`);
}

/** Same BM25-style smoothed idf as the knowledge recall (lexical-index.ts idfOf). */
function idfOf(docCount: number, df: number): number {
  return Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
}

/**
 * Build one workspace's index, yielding to I/O between batches so a large
 * workspace does not stall the event loop.
 *
 * @param rows - The workspace's notes / ワークスペースのノート
 * @returns The index / 索引
 */
export async function buildNoteLexicalIndex(rows: NoteIndexRow[]): Promise<NoteLexicalIndex> {
  const df = new Map<number, number>();
  const docs: NoteIndexDoc[] = [];
  for (const row of rows) {
    const codes = noteDocCodes(row.title, row.content);
    for (const g of codes) df.set(g, (df.get(g) ?? 0) + 1);
    docs.push({
      id: row.id,
      codes,
      mark: versionMark(row),
      updatedAt: row.updatedAt.getTime(),
      themeId: row.themeId,
      categoryId: row.categoryId ?? null,
      folderId: row.folderId ?? null,
      eligible: isPassableContent(row.content),
    });
    if (docs.length % 32 === 0) await yieldToIO();
  }
  const idf = new Map<number, number>();
  for (const [g, n] of df) idf.set(g, idfOf(docs.length, n));
  return { docs, idf, unseenIdf: idfOf(docs.length, 0), builtAt: Date.now() };
}

/** The cache key of a workspace; the NULL partition is its own key. */
function keyOf(workspaceId: number | null): string {
  return workspaceId === null ? 'workspace:null' : `workspace:${workspaceId}`;
}

const cache = new Map<string, NoteLexicalIndex>();
const inflight = new Map<string, Promise<NoteLexicalIndex>>();
// Bumped on every drop, so a build that read the notes before the drop is not
// cached as if it were current.
const generations = new Map<string, number>();

async function loadRows(workspaceId: number | null): Promise<NoteIndexRow[]> {
  const rows = (await prisma.note.findMany({
    where: { workspaceId },
    select: {
      id: true,
      workspaceId: true,
      title: true,
      content: true,
      version: true,
      updatedAt: true,
      themeId: true,
      categoryId: true,
      folderId: true,
    },
    orderBy: { id: 'asc' },
  })) as (NoteIndexRow & { workspaceId: number | null })[];
  // Equality again: a client that ignored the condition must still not mix
  // another workspace's notes into this index.
  return rows.filter((r) => (r.workspaceId ?? null) === workspaceId);
}

function startBuild(workspaceId: number | null): Promise<NoteLexicalIndex> {
  const key = keyOf(workspaceId);
  const running = inflight.get(key);
  if (running) return running;
  const generation = generations.get(key) ?? 0;
  const started = Date.now();
  const build = (async () => {
    const index = await buildNoteLexicalIndex(await loadRows(workspaceId));
    if ((generations.get(key) ?? 0) === generation) cache.set(key, index);
    log.info(
      { workspace: key, docs: index.docs.length, ms: Date.now() - started },
      '[note-lexical-index] built',
    );
    return index;
  })().finally(() => {
    if (inflight.get(key) === build) inflight.delete(key);
  });
  inflight.set(key, build);
  return build;
}

function freshIndex(workspaceId: number | null): NoteLexicalIndex | null {
  const index = cache.get(keyOf(workspaceId));
  return index && Date.now() - index.builtAt < NOTE_INDEX_TTL_MS ? index : null;
}

/**
 * The workspace's index if it is ready; otherwise starts a build in the
 * background and returns null without waiting (§2.3: a request never waits
 * for the index).
 *
 * @param workspaceId - The request's workspace; null = NULL partition / ワークスペース
 * @returns The ready index, or null while it is being built / 構築済みの索引（無ければ null）
 */
export function peekNoteLexicalIndex(workspaceId: number | null): NoteLexicalIndex | null {
  const ready = freshIndex(workspaceId);
  if (ready) return ready;
  startBuild(workspaceId).catch((err) =>
    log.warn({ err, workspace: keyOf(workspaceId) }, '[note-lexical-index] build failed'),
  );
  return null;
}

/**
 * The workspace's index, building it and waiting when needed (warm-up,
 * measurements and tests — never on a chat request).
 *
 * @param workspaceId - The workspace; null = NULL partition / ワークスペース
 * @returns The index / 索引
 */
export async function ensureNoteLexicalIndex(
  workspaceId: number | null,
): Promise<NoteLexicalIndex> {
  return freshIndex(workspaceId) ?? startBuild(workspaceId);
}

/**
 * Drop a workspace's index after a note in it was saved, deleted or moved.
 * The next request rebuilds it in the background.
 *
 * @param workspaceId - The workspace whose notes changed / 変更のあったワークスペース
 */
export function invalidateNoteLexicalIndex(workspaceId: number | null): void {
  const key = keyOf(workspaceId);
  cache.delete(key);
  generations.set(key, (generations.get(key) ?? 0) + 1);
}

/** Drop every workspace's index (tests). */
export function resetNoteLexicalIndexes(): void {
  for (const key of new Set([...cache.keys(), ...inflight.keys()])) {
    generations.set(key, (generations.get(key) ?? 0) + 1);
  }
  cache.clear();
}
