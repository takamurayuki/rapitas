/**
 * CopilotNoteMemory
 *
 * Chooses which of the user's notes ラピ is given for one message (nav78
 * design §2.3 steps 1–7) and writes them into a NOTE-DATA block:
 *
 *   1. the task's linked notes (deliverables first, then newest);
 *   2. keyword candidates from the workspace's lexical index, scored
 *      s(n) = max(score(q0), 0.8 × score(q1)) + b(n) and kept when ≥ τ;
 *   3. legacy HTML and empty bodies excluded;
 *   4. a note in both lists counted once, as a task note;
 *   5. filled into the budget, task notes first up to their cap;
 *   6. re-read just before injection, by id and workspace, and dropped when
 *      deleted, moved out, unlinked, or (keyword notes) rewritten to below τ;
 *   7. excerpts cut from the re-read body.
 *
 * Every read names the request's workspace explicitly; the NULL partition
 * sees only NULL notes. Not responsible for the on/off setting, the cache
 * rules or the references shown to the user — see copilot-chat-service.ts.
 */
import { randomUUID } from 'crypto';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { prepareLexicalQuery, scoreDocument, toBigramCodes } from '../memory/recall/lexical-index';
import { requestWorkspaceId } from '../notes/note-scope';
import type { PrismaInstance } from '../notes/note-record';
import { resolveEffectiveTheme } from '../notes/placement/effective-theme';
import { describePlacement, loadPlacementLookup } from '../notes/placement/describe-placement';
import { isDeliverableSource } from '../notes/placement/placement-types';
import {
  isPassableContent,
  noteDocCodes,
  peekNoteLexicalIndex,
  versionMark,
  type NoteLexicalIndex,
} from '../notes/memory/note-lexical-index';
import {
  MIN_EXCERPT_CHARS,
  MIN_QUERY_BIGRAMS,
  NOTE_MEMORY_LIMITS_EXPLICIT,
  NOTE_MEMORY_LIMITS_NORMAL,
  PREVIOUS_TURN_WEIGHT,
  RECHECK_PREFETCH,
  RECHECK_TASK_PREFETCH,
  SAME_THEME_BONUS,
} from './copilot-note-memory-config';
import { buildNoteContext, cutExcerpt, type NoteContextEntry } from './copilot-note-context';

const log = createLogger('copilot-note-memory');

/** A note passed to the model, as the response and the saved reply carry it. */
export interface NoteReference {
  noteId: string;
  title: string;
  /** ISO-8601 `Note.updatedAt` at the time it was passed. */
  updatedAt: string;
}

/** What one selection produced. */
export interface NoteMemorySelection {
  /** The NOTE-DATA block; '' when no note is passed. */
  block: string;
  /** The notes in the block, in order. */
  references: NoteReference[];
  /** Time spent on steps 1–7, for the latency log (§4.1 condition 11). */
  elapsedMs: number;
  /** Whether keyword candidates could be looked up (index ready). */
  indexReady: boolean;
}

/** One query the notes are matched against. */
interface Query {
  codes: Int32Array;
  weight: number;
}

/** A candidate on its way through steps 4–6. */
interface Candidate {
  id: string;
  kind: 'task' | 'keyword';
  /** Keyword notes: the version mark the index scored. */
  mark?: string;
  /** The query that decided the score, for positioning the excerpt. */
  queryCodes: Int32Array | null;
}

/** A row as step 6 re-reads it. */
interface RecheckRow {
  id: string;
  workspaceId: number | null;
  title: string;
  content: string;
  version: string | null;
  updatedAt: Date;
  themeId: number | null;
  categoryId: number | null;
  folderId: number | null;
  taskLinks?: { taskId: number }[];
}

/** Injection points for tests and measurements. */
export interface NoteMemoryDeps {
  db?: PrismaInstance;
  peekIndex?: (workspaceId: number | null) => NoteLexicalIndex | null;
  /** Runs between choosing the candidates (step 5) and re-reading them (step 6). */
  beforeRecheck?: (candidateIds: string[]) => Promise<void> | void;
}

/** Input of one selection. */
export interface NoteMemoryInput {
  message: string;
  conversationHistory: Array<{ role: string; content: string }>;
  taskId?: number;
  explicit: boolean;
}

/** q0 (this message) and q1 (the previous user turn), each only when long enough. */
function buildQueries(message: string, history: NoteMemoryInput['conversationHistory']): Query[] {
  const previous = [...history].reverse().find((turn) => turn.role === 'user');
  const texts: Array<[string, number]> = [[message, 1]];
  if (previous) texts.push([previous.content, PREVIOUS_TURN_WEIGHT]);
  return texts
    .map(([text, weight]) => ({ codes: toBigramCodes(prepareLexicalQuery(text)), weight }))
    .filter((q) => q.codes.length >= MIN_QUERY_BIGRAMS);
}

/**
 * s(n) for one document: the best weighted query score plus the theme bonus.
 * The bonus never makes a candidate on its own: with no lexical match the
 * score is 0.
 *
 * @param queries - q0 / q1 / 照合文
 * @param docCodes - The note's bigram codes / ノートの符号列
 * @param index - The workspace index (idf table) / 索引
 * @param bonus - b(n) / 同じテーマの加点
 * @returns The score and the codes of the query that decided it / 一致度と決めた照合文
 */
export function scoreNote(
  queries: Query[],
  docCodes: Int32Array,
  index: Pick<NoteLexicalIndex, 'idf' | 'unseenIdf'>,
  bonus: number,
): { score: number; queryCodes: Int32Array | null } {
  let best = 0;
  let queryCodes: Int32Array | null = null;
  for (const q of queries) {
    const s = q.weight * scoreDocument(q.codes, docCodes, index.idf, index.unseenIdf);
    if (s > best) {
      best = s;
      queryCodes = q.codes;
    }
  }
  return best > 0 ? { score: best + bonus, queryCodes } : { score: 0, queryCodes: null };
}

/** Step 1: the task's notes in this workspace, deliverables first then newest. */
async function taskCandidates(db: PrismaInstance, taskId: number, ws: number | null) {
  const links = (await db.noteTaskLink.findMany({
    where: { taskId, note: { workspaceId: ws } },
    select: {
      note: {
        select: { id: true, workspaceId: true, source: true, content: true, updatedAt: true },
      },
    },
  })) as {
    note: {
      id: string;
      workspaceId: number | null;
      source: string;
      content: string;
      updatedAt: Date;
    };
  }[];
  return links
    .map((l) => l.note)
    .filter((n) => (n.workspaceId ?? null) === ws && isPassableContent(n.content))
    .sort(
      (a, b) =>
        Number(isDeliverableSource(b.source)) - Number(isDeliverableSource(a.source)) ||
        b.updatedAt.getTime() - a.updatedAt.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

/** Step 2: keyword candidates at or above τ, best first. */
function keywordCandidates(
  index: NoteLexicalIndex,
  queries: Query[],
  themeId: number | null,
  threshold: number,
): Array<Candidate & { score: number; updatedAt: number }> {
  if (queries.length === 0) return [];
  const hits: Array<Candidate & { score: number; updatedAt: number }> = [];
  for (const doc of index.docs) {
    if (!doc.eligible) continue; // step 3
    const bonus = themeId !== null && doc.themeId === themeId ? SAME_THEME_BONUS : 0;
    const { score, queryCodes } = scoreNote(queries, doc.codes, index, bonus);
    if (score < threshold) continue;
    hits.push({
      id: doc.id,
      kind: 'keyword',
      mark: doc.mark,
      queryCodes,
      score,
      updatedAt: doc.updatedAt,
    });
  }
  return hits.sort(
    (a, b) =>
      b.score - a.score || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * Where the stage-2 per-placement "記憶に使わない" exclusion (NoteMemoryExclusion,
 * design Q1 (b)) plugs in, at both step 3 and step 6.
 * TODO: Check NoteMemoryExclusion here once stage 2 adds it; until then nothing is excluded by placement.
 */
function excludedByPlacement(
  _row: Pick<RecheckRow, 'themeId' | 'categoryId' | 'folderId'>,
): boolean {
  return false;
}

/**
 * Choose the notes for one message and write their block.
 *
 * @param input - Message, history, task and whether notes were asked for / 発言・履歴・タスク・明示
 * @param deps - Test and measurement injections / テスト用の差し替え
 * @returns The block, the references and the time taken / 区画・出典・所要時間
 */
export async function selectNoteMemory(
  input: NoteMemoryInput,
  deps: NoteMemoryDeps = {},
): Promise<NoteMemorySelection> {
  const started = performance.now();
  const db = deps.db ?? prisma;
  const ws = requestWorkspaceId();
  const limits = input.explicit ? NOTE_MEMORY_LIMITS_EXPLICIT : NOTE_MEMORY_LIMITS_NORMAL;
  const queries = buildQueries(input.message, input.conversationHistory);

  const tasks = input.taskId ? await taskCandidates(db, input.taskId, ws) : [];
  const index = (deps.peekIndex ?? peekNoteLexicalIndex)(ws);
  const themeId =
    index && input.taskId && queries.length > 0
      ? await resolveEffectiveTheme(db, input.taskId)
      : null;
  const keywordHits = index ? keywordCandidates(index, queries, themeId, limits.threshold) : [];

  // Step 4: a note that is both stays a task note; its score still places the excerpt.
  const keywordQuery = new Map(keywordHits.map((h) => [h.id, h.queryCodes]));
  const taskIds = new Set(tasks.map((t) => t.id));
  const prefetch: Candidate[] = [
    ...tasks
      .slice(0, RECHECK_TASK_PREFETCH)
      .map(
        (t): Candidate => ({ id: t.id, kind: 'task', queryCodes: keywordQuery.get(t.id) ?? null }),
      ),
    ...keywordHits.filter((h) => !taskIds.has(h.id)),
  ].slice(0, RECHECK_PREFETCH);

  await deps.beforeRecheck?.(prefetch.map((c) => c.id));
  const rows =
    prefetch.length > 0
      ? await recheckRows(db, prefetch, ws, input.taskId)
      : new Map<string, RecheckRow>();

  const recheck = (c: Candidate): { row: RecheckRow; queryCodes: Int32Array | null } | null => {
    const row = rows.get(c.id);
    if (!row || (row.workspaceId ?? null) !== ws) return null;
    if (!isPassableContent(row.content) || excludedByPlacement(row)) return null;
    if (c.kind === 'task')
      return (row.taskLinks ?? []).length > 0 ? { row, queryCodes: c.queryCodes } : null;
    if (!index || versionMark(row) === c.mark) return { row, queryCodes: c.queryCodes };
    // Rewritten since indexed: score the re-read text with the same queries.
    const bonus = themeId !== null && row.themeId === themeId ? SAME_THEME_BONUS : 0;
    const rescored = scoreNote(queries, noteDocCodes(row.title, row.content), index, bonus);
    return rescored.score >= limits.threshold ? { row, queryCodes: rescored.queryCodes } : null;
  };

  const chosen = planWithRecheck(prefetch, limits, recheck);
  const entries = await toEntries(db, chosen, limits);
  const elapsedMs = performance.now() - started;
  log.info(
    {
      ms: Math.round(elapsedMs * 10) / 10,
      indexReady: index !== null,
      explicit: input.explicit,
      taskCandidates: tasks.length,
      keywordCandidates: keywordHits.length,
      passed: entries.length,
    },
    '[note-memory] selected',
  );
  return {
    block:
      entries.length > 0
        ? buildNoteContext(
            entries.map((e) => e.entry),
            randomUUID(),
          )
        : '',
    references: entries.map((e) => e.reference),
    elapsedMs,
    indexReady: index !== null,
  };
}

/** Step 6's single read: id + workspace, with the link to this task when there is one. */
async function recheckRows(
  db: PrismaInstance,
  candidates: Candidate[],
  ws: number | null,
  taskId: number | undefined,
): Promise<Map<string, RecheckRow>> {
  const found = (await db.note.findMany({
    where: { id: { in: candidates.map((c) => c.id) }, workspaceId: ws },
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
      ...(taskId ? { taskLinks: { where: { taskId }, select: { taskId: true } } } : {}),
    },
  })) as RecheckRow[];
  return new Map(found.map((r) => [r.id, r]));
}

/**
 * Steps 5 and 6 together: fill the budget in step-5 order, re-check what was
 * taken, and when one is dropped fill again from the next candidate — task
 * notes first up to their cap, then keyword notes — until the plan holds.
 */
function planWithRecheck(
  candidates: Candidate[],
  limits: typeof NOTE_MEMORY_LIMITS_NORMAL,
  recheck: (c: Candidate) => { row: RecheckRow; queryCodes: Int32Array | null } | null,
): Array<{ row: RecheckRow; queryCodes: Int32Array | null }> {
  const results = new Map<string, ReturnType<typeof recheck>>();
  for (;;) {
    const plan: Candidate[] = [];
    let taskTaken = 0;
    for (const c of candidates) {
      if (plan.length >= limits.maxNotes) break;
      if (results.has(c.id) && results.get(c.id) === null) continue;
      if (c.kind === 'task' && taskTaken >= limits.maxTaskNotes) continue;
      plan.push(c);
      if (c.kind === 'task') taskTaken += 1;
    }
    let droppedAny = false;
    for (const c of plan) {
      if (results.has(c.id)) continue;
      const checked = recheck(c);
      results.set(c.id, checked);
      if (!checked) droppedAny = true;
    }
    if (!droppedAny) {
      return plan.map((c) => results.get(c.id) as NonNullable<ReturnType<typeof recheck>>);
    }
  }
}

/** Step 7 and the block's headings: excerpts within the budget, placement names. */
async function toEntries(
  db: PrismaInstance,
  chosen: Array<{ row: RecheckRow; queryCodes: Int32Array | null }>,
  limits: typeof NOTE_MEMORY_LIMITS_NORMAL,
): Promise<Array<{ entry: NoteContextEntry; reference: NoteReference }>> {
  if (chosen.length === 0) return [];
  const lookup = await loadPlacementLookup(db, {
    themeIds: chosen.flatMap((c) => (c.row.themeId != null ? [c.row.themeId] : [])),
    categoryIds: chosen.flatMap((c) => (c.row.categoryId != null ? [c.row.categoryId] : [])),
    folderIds: chosen.flatMap((c) => (c.row.folderId != null ? [c.row.folderId] : [])),
  });
  const out: Array<{ entry: NoteContextEntry; reference: NoteReference }> = [];
  let remaining = limits.maxTotalChars;
  for (const { row, queryCodes } of chosen) {
    // A fragment this short means nothing on its own; stop rather than send it.
    if (remaining < MIN_EXCERPT_CHARS) break;
    const excerpt = cutExcerpt(
      row.content,
      queryCodes,
      Math.min(limits.maxExcerptChars, remaining),
    );
    remaining -= Array.from(excerpt).length;
    const placement = describePlacement(row, lookup);
    const placementName =
      placement.kind === 'theme'
        ? placement.themeName
        : placement.kind === 'category'
          ? placement.categoryName
          : placement.kind === 'folder'
            ? placement.folderName
            : '未分類';
    out.push({
      entry: { title: row.title, placementName, updatedAt: row.updatedAt, excerpt },
      reference: { noteId: row.id, title: row.title, updatedAt: row.updatedAt.toISOString() },
    });
  }
  return out;
}
