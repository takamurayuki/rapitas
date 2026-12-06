/**
 * CopilotNoteRecheck
 *
 * The last look at the chosen notes before the model call (nav78 design §2.3
 * steps 5–7): re-read each candidate by id and the request's workspace, check
 * it ((a) deleted / moved out / unlinked / empty, (b)–(c) keyword notes whose
 * text or same-theme bonus changed are re-scored against τ, (d) task notes
 * are not re-scored), refill a dropped slot from the next candidate in step-5
 * order, and cut the excerpts from the re-read body. The NOTE-DATA block and
 * the references are built only from the notes that passed here.
 *
 * Re-reads are lazy and share one budget (RECHECK_PREFETCH rows): each round
 * reads only the candidates the current plan would pass, so a dropped task
 * note is replaced by the next task note and a long list of task links can
 * never starve the keyword candidates of re-reads.
 *
 * Not responsible for choosing the candidates — see copilot-note-memory.ts.
 */
import { randomUUID } from 'crypto';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import type { PrismaInstance } from '../notes/note-record';
import {
  describePlacement,
  emptyLookup,
  loadPlacementLookup,
  type PlacementLookup,
} from '../notes/placement/describe-placement';
import {
  isPassableContent,
  noteDocCodes,
  versionMark,
} from '../notes/memory/note-lexical-index';
import { MIN_EXCERPT_CHARS, RECHECK_PREFETCH } from './copilot-note-memory-config';
import { buildNoteContext, cutExcerpt, type NoteContextEntry } from './copilot-note-context';
import { scoreNote, themeBonus } from './copilot-note-scoring';
import type {
  NoteCandidate,
  NoteMemoryDeps,
  NoteMemoryPlan,
  NoteMemorySelection,
  NoteReference,
} from './copilot-note-memory';

const log = createLogger('copilot-note-memory');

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

/** A candidate that passed the re-check. */
interface Checked {
  row: RecheckRow;
  queryCodes: Int32Array | null;
}

/**
 * Where the stage-2 per-placement "記憶に使わない" exclusion (NoteMemoryExclusion,
 * design Q1 (b)) plugs in.
 * TODO: Check NoteMemoryExclusion here once stage 2 adds it; until then nothing is excluded by placement.
 */
function excludedByPlacement(
  _row: Pick<RecheckRow, 'themeId' | 'categoryId' | 'folderId'>,
): boolean {
  return false;
}

/** Step 6's read of one batch: id + workspace, with the link to this task when there is one. */
async function readRows(
  db: PrismaInstance,
  ids: string[],
  ws: number | null,
  taskId: number | undefined,
): Promise<RecheckRow[]> {
  return (await db.note.findMany({
    where: { id: { in: ids }, workspaceId: ws },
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
}

function mergeLookup(into: PlacementLookup, from: PlacementLookup): void {
  for (const [id, row] of from.themes) into.themes.set(id, row);
  for (const [id, row] of from.categories) into.categories.set(id, row);
  for (const [id, row] of from.folders) into.folders.set(id, row);
}

/** Step 5's order over what has not been dropped: task notes up to their cap, then keyword notes. */
function budgetPlan(
  candidates: NoteCandidate[],
  plan: NoteMemoryPlan,
  results: Map<string, Checked | null>,
): NoteCandidate[] {
  const out: NoteCandidate[] = [];
  let taskTaken = 0;
  for (const c of candidates) {
    if (out.length >= plan.limits.maxNotes) break;
    if (results.get(c.id) === null) continue;
    if (c.kind === 'task' && taskTaken >= plan.limits.maxTaskNotes) continue;
    out.push(c);
    if (c.kind === 'task') taskTaken += 1;
  }
  return out;
}

/** (a)–(d) for one candidate against its re-read row. */
function check(
  c: NoteCandidate,
  row: RecheckRow | undefined,
  plan: NoteMemoryPlan,
  lookup: PlacementLookup,
): Checked | null {
  if (!row || (row.workspaceId ?? null) !== plan.ws) return null;
  if (!isPassableContent(row.content) || excludedByPlacement(row)) return null;
  if (c.kind === 'task') {
    return (row.taskLinks ?? []).length > 0 ? { row, queryCodes: c.queryCodes } : null;
  }
  if (!plan.index) return null; // keyword candidates only exist with an index
  const sameText = versionMark(row) === c.mark;
  const bonus = themeBonus(row, plan.taskThemeId, lookup);
  if (sameText && bonus === c.bonus) return { row, queryCodes: c.queryCodes };
  // The text or the effective theme changed since the selection: measure again.
  const docCodes = sameText && c.codes ? c.codes : noteDocCodes(row.title, row.content);
  const rescored = scoreNote(plan.queries, docCodes, plan.index, bonus);
  return rescored.score >= plan.limits.threshold ? { row, queryCodes: rescored.queryCodes } : null;
}

/** Steps 5–6: re-read and check in budget order until the plan holds. */
async function recheck(
  db: PrismaInstance,
  plan: NoteMemoryPlan,
  deps: NoteMemoryDeps,
): Promise<{ chosen: Checked[]; lookup: PlacementLookup; reads: number }> {
  const rows = new Map<string, RecheckRow>();
  const fetched = new Set<string>();
  const results = new Map<string, Checked | null>();
  const lookup = emptyLookup();
  let reads = 0;
  for (;;) {
    const current = budgetPlan(plan.candidates, plan, results);
    const unread = current.filter((c) => !fetched.has(c.id));
    const batch = unread.slice(0, Math.max(0, RECHECK_PREFETCH - fetched.size));
    // Past the shared budget a candidate is never confirmed, so it is never passed.
    for (const c of unread.slice(batch.length)) results.set(c.id, null);
    if (batch.length > 0) {
      if (reads === 0) await deps.beforeRecheck?.(current.map((c) => c.id));
      const found = await readRows(
        db,
        batch.map((c) => c.id),
        plan.ws,
        plan.taskId,
      );
      for (const c of batch) fetched.add(c.id);
      for (const r of found) rows.set(r.id, r);
      reads += 1;
      const ids = (key: 'themeId' | 'categoryId' | 'folderId') =>
        found.flatMap((r) => (r[key] != null ? [r[key] as number] : []));
      mergeLookup(
        lookup,
        await loadPlacementLookup(db, {
          themeIds: [...ids('themeId'), ...(plan.taskThemeId !== null ? [plan.taskThemeId] : [])],
          categoryIds: ids('categoryId'),
          folderIds: ids('folderId'),
        }),
      );
    }
    let droppedAny = false;
    for (const c of current) {
      if (results.has(c.id)) {
        if (results.get(c.id) === null) droppedAny = true;
        continue;
      }
      const checked = check(c, rows.get(c.id), plan, lookup);
      results.set(c.id, checked);
      if (!checked) droppedAny = true;
    }
    if (!droppedAny) {
      return { chosen: current.map((c) => results.get(c.id) as Checked), lookup, reads };
    }
  }
}

/** Step 7 and the block's headings: excerpts within the budget, placement names. */
function toEntries(
  chosen: Checked[],
  plan: NoteMemoryPlan,
  lookup: PlacementLookup,
): Array<{ entry: NoteContextEntry; reference: NoteReference }> {
  const out: Array<{ entry: NoteContextEntry; reference: NoteReference }> = [];
  let remaining = plan.limits.maxTotalChars;
  for (const { row, queryCodes } of chosen) {
    // A fragment this short means nothing on its own; stop rather than send it.
    if (remaining < MIN_EXCERPT_CHARS) break;
    const excerpt = cutExcerpt(
      row.content,
      queryCodes,
      Math.min(plan.limits.maxExcerptChars, remaining),
    );
    remaining -= Array.from(excerpt).length;
    const placement = describePlacement(row, lookup);
    const placementName =
      (placement.kind === 'theme'
        ? placement.themeName
        : placement.kind === 'category'
          ? placement.categoryName
          : placement.kind === 'folder'
            ? placement.folderName
            : null) ?? '未分類';
    out.push({
      entry: { title: row.title, placementName, updatedAt: row.updatedAt, excerpt },
      reference: { noteId: row.id, title: row.title, updatedAt: row.updatedAt.toISOString() },
    });
  }
  return out;
}

/**
 * Steps 6–7, run immediately before the model call: re-read and re-check the
 * planned candidates and build the block and references from what passed.
 *
 * @param plan - planNoteMemory's result / 候補の計画
 * @param deps - Test injections / テスト用の差し替え
 * @returns The block, the references and the time taken / 区画・出典・所要時間
 */
export async function finalizeNoteMemory(
  plan: NoteMemoryPlan,
  deps: NoteMemoryDeps = {},
): Promise<NoteMemorySelection> {
  const started = performance.now();
  const db = deps.db ?? prisma;
  const { chosen, lookup, reads } =
    plan.candidates.length > 0
      ? await recheck(db, plan, deps)
      : { chosen: [], lookup: emptyLookup(), reads: 0 };
  const pairs = toEntries(chosen, plan, lookup);
  const elapsedMs = plan.planMs + (performance.now() - started);
  log.info(
    {
      ms: Math.round(elapsedMs * 10) / 10,
      indexReady: plan.index !== null,
      taskCandidates: plan.taskCount,
      keywordCandidates: plan.keywordCount,
      recheckReads: reads,
      passed: pairs.length,
    },
    '[note-memory] selected',
  );
  const nonce = randomUUID();
  const entries = pairs.map((p) => p.entry);
  return {
    block: entries.length > 0 ? buildNoteContext(entries, nonce) : '',
    references: pairs.map((p) => p.reference),
    entries,
    nonce,
    elapsedMs,
    indexReady: plan.index !== null,
  };
}

/**
 * The same selection with only its first `count` notes: whole sections and
 * their references dropped together from the tail (used to fit an input
 * ceiling, §2.4 / §2.5 — a cut section must not stay in the references).
 *
 * @param selection - The finalized selection / 確定した選択
 * @param count - Notes to keep / 残す件数
 * @returns The trimmed selection / 末尾を落とした選択
 */
export function keepFirstNotes(
  selection: NoteMemorySelection,
  count: number,
): NoteMemorySelection {
  if (count >= selection.entries.length) return selection;
  const entries = selection.entries.slice(0, Math.max(0, count));
  return {
    ...selection,
    entries,
    references: selection.references.slice(0, entries.length),
    block: entries.length > 0 ? buildNoteContext(entries, selection.nonce) : '',
  };
}
