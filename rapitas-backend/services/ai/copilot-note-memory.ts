/**
 * CopilotNoteMemory
 *
 * Chooses which of the user's notes ラピ is given for one message (nav78
 * design §2.3 steps 1–7) in two phases:
 *
 *   planNoteMemory (steps 1–5, early in the request)
 *     1. the task's linked notes (deliverables first, then newest);
 *     2. keyword candidates from the workspace's lexical index, scored
 *        s(n) = max(score(q0), 0.8 × score(q1)) + b(n) and kept when ≥ τ;
 *     3. legacy HTML and empty bodies excluded;
 *     4. a note in both lists counted once, as a task note;
 *     5. the candidates ordered for the budget, task notes first.
 *   finalizeNoteMemory (steps 6–7, copilot-note-recheck.ts)
 *     6. re-read and re-checked just before the model call;
 *     7. excerpts cut from the re-read body, and the NOTE-DATA block.
 *
 * The split exists so nothing awaited between the two (page fetches, the
 * companion context) can let a delete, move, unlink or rewrite slip into the
 * injected text (§2.3 step 6, §2.8).
 *
 * Every read names the request's workspace explicitly; the NULL partition
 * sees only NULL notes. Not responsible for the on/off setting, the cache
 * rules or the references shown to the user — see copilot-chat-service.ts.
 */
import { prisma } from '../../config/database';
import { requestWorkspaceId } from '../notes/note-scope';
import type { PrismaInstance } from '../notes/note-record';
import { resolveEffectiveTheme } from '../notes/placement/effective-theme';
import {
  emptyLookup,
  loadPlacementLookup,
  type PlacementLookup,
} from '../notes/placement/describe-placement';
import { isDeliverableSource } from '../notes/placement/placement-types';
import {
  isPassableContent,
  peekNoteLexicalIndex,
  type NoteLexicalIndex,
} from '../notes/memory/note-lexical-index';
import {
  NOTE_MEMORY_LIMITS_EXPLICIT,
  NOTE_MEMORY_LIMITS_NORMAL,
  type NoteMemoryLimits,
} from './copilot-note-memory-config';
import type { NoteContextEntry } from './copilot-note-context';
import { buildNoteQueries, scoreNote, themeBonus, type NoteQuery } from './copilot-note-scoring';
import { finalizeNoteMemory } from './copilot-note-recheck';

export { scoreNote } from './copilot-note-scoring';
export { finalizeNoteMemory, keepFirstNotes } from './copilot-note-recheck';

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
  /** The block's sections, parallel to `references` (for trimming whole sections). */
  entries: NoteContextEntry[];
  /** The block's nonce, so a trimmed block keeps the same delimiters. */
  nonce: string;
  /** Time spent on steps 1–7, for the latency log (§4.1 condition 11). */
  elapsedMs: number;
  /** Whether keyword candidates could be looked up (index ready). */
  indexReady: boolean;
}

/** A candidate on its way through steps 4–6. */
export interface NoteCandidate {
  id: string;
  kind: 'task' | 'keyword';
  /** Keyword notes: the version mark the index scored. */
  mark?: string;
  /** Keyword notes: the indexed codes, re-scored when only the bonus changed. */
  codes?: Int32Array;
  /** Keyword notes: the b(n) the selection scored with. */
  bonus: number;
  /** The query that decided the score, for positioning the excerpt. */
  queryCodes: Int32Array | null;
}

/** Steps 1–5's result, carried to the re-check just before the model call. */
export interface NoteMemoryPlan {
  ws: number | null;
  limits: NoteMemoryLimits;
  queries: NoteQuery[];
  index: NoteLexicalIndex | null;
  /** The task's effective theme when the plan was made (b(n)); null = no bonus. The re-check resolves it again. */
  taskThemeId: number | null;
  taskId?: number;
  /** Every candidate in step-5 order: task notes (all of them), then keyword notes. */
  candidates: NoteCandidate[];
  taskCount: number;
  keywordCount: number;
  /** Time steps 1–5 took (the latency log adds the re-check's). */
  planMs: number;
}

/** Injection points for tests and measurements. */
export interface NoteMemoryDeps {
  db?: PrismaInstance;
  peekIndex?: (workspaceId: number | null) => NoteLexicalIndex | null;
  /** Runs at the start of the re-check (step 6), just before the first re-read. */
  beforeRecheck?: (candidateIds: string[]) => Promise<void> | void;
}

/** Input of one selection. */
export interface NoteMemoryInput {
  message: string;
  conversationHistory: Array<{ role: string; content: string }>;
  taskId?: number;
  explicit: boolean;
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
  queries: NoteQuery[],
  taskThemeId: number | null,
  lookup: PlacementLookup,
  threshold: number,
): Array<NoteCandidate & { score: number; updatedAt: number }> {
  if (queries.length === 0) return [];
  const hits: Array<NoteCandidate & { score: number; updatedAt: number }> = [];
  for (const doc of index.docs) {
    if (!doc.eligible) continue; // step 3
    const bonus = themeBonus(doc, taskThemeId, lookup);
    const { score, queryCodes } = scoreNote(queries, doc.codes, index, bonus);
    if (score < threshold) continue;
    hits.push({
      id: doc.id,
      kind: 'keyword',
      mark: doc.mark,
      codes: doc.codes,
      bonus,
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
 * Steps 1–5: the candidates in budget order. Reads only the task's links,
 * the task's effective theme and the in-memory index; the notes' text is
 * read again by finalizeNoteMemory just before the model call.
 *
 * @param input - Message, history, task and whether notes were asked for / 発言・履歴・タスク・明示
 * @param deps - Test and measurement injections / テスト用の差し替え
 * @returns The plan to re-check / 再確認する候補の計画
 */
export async function planNoteMemory(
  input: NoteMemoryInput,
  deps: NoteMemoryDeps = {},
): Promise<NoteMemoryPlan> {
  const started = performance.now();
  const db = deps.db ?? prisma;
  const ws = requestWorkspaceId();
  const limits = input.explicit ? NOTE_MEMORY_LIMITS_EXPLICIT : NOTE_MEMORY_LIMITS_NORMAL;
  const queries = buildNoteQueries(input.message, input.conversationHistory);

  const tasks = input.taskId ? await taskCandidates(db, input.taskId, ws) : [];
  const index = (deps.peekIndex ?? peekNoteLexicalIndex)(ws);
  const taskThemeId =
    index && input.taskId && queries.length > 0
      ? await resolveEffectiveTheme(db, input.taskId)
      : null;
  const themeLookup =
    taskThemeId !== null
      ? await loadPlacementLookup(db, { themeIds: [taskThemeId], categoryIds: [], folderIds: [] })
      : emptyLookup();
  const keywordHits = index
    ? keywordCandidates(index, queries, taskThemeId, themeLookup, limits.threshold)
    : [];

  // Step 4: a note that is both stays a task note; its score still places the excerpt.
  const keywordQuery = new Map(keywordHits.map((h) => [h.id, h.queryCodes]));
  const taskIds = new Set(tasks.map((t) => t.id));
  const candidates: NoteCandidate[] = [
    ...tasks.map(
      (t): NoteCandidate => ({
        id: t.id,
        kind: 'task',
        bonus: 0,
        queryCodes: keywordQuery.get(t.id) ?? null,
      }),
    ),
    ...keywordHits.filter((h) => !taskIds.has(h.id)),
  ];
  return {
    ws,
    limits,
    queries,
    index,
    taskThemeId,
    taskId: input.taskId,
    candidates,
    taskCount: tasks.length,
    keywordCount: keywordHits.length,
    planMs: performance.now() - started,
  };
}

/**
 * Plan and finalize back to back (measurements and callers with nothing to
 * await in between).
 *
 * @param input - Message, history, task and whether notes were asked for / 発言・履歴・タスク・明示
 * @param deps - Test and measurement injections / テスト用の差し替え
 * @returns The block, the references and the time taken / 区画・出典・所要時間
 */
export async function selectNoteMemory(
  input: NoteMemoryInput,
  deps: NoteMemoryDeps = {},
): Promise<NoteMemorySelection> {
  return finalizeNoteMemory(await planNoteMemory(input, deps), deps);
}
