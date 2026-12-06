/**
 * CopilotNoteRecheckReads
 *
 * The lazy re-reads of nav78 design §2.3 step 6: re-read the candidates the
 * current step-5 plan would pass, check each ((a) deleted / moved out /
 * unlinked / empty, (b)–(c) keyword notes whose text or same-theme bonus
 * changed are re-scored against τ, (d) task notes are not re-scored), and
 * refill a dropped slot from the next candidate, until the plan holds.
 *
 * The re-reads share one budget (RECHECK_PREFETCH rows), spent in step-5 fill
 * order: while a task note that could still fill a task slot is unread, the
 * keyword notes' reads never take the rows it may need.
 *
 * Not responsible for the last re-read, the excerpts or the block — see
 * copilot-note-recheck.ts.
 */
import type { PrismaInstance } from '../notes/note-record';
import {
  emptyLookup,
  loadPlacementLookup,
  type PlacementLookup,
} from '../notes/placement/describe-placement';
import { isPassableContent, noteDocCodes, versionMark } from '../notes/memory/note-lexical-index';
import { RECHECK_PREFETCH } from './copilot-note-memory-config';
import { scoreNote, themeBonus } from './copilot-note-scoring';
import type { NoteCandidate, NoteMemoryDeps, NoteMemoryPlan } from './copilot-note-memory';

/** A row as step 6 re-reads it. */
export interface RecheckRow {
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
export interface Checked {
  kind: NoteCandidate['kind'];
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

/**
 * Step 6's read of one batch: id + workspace, with the link to this task when
 * there is one — one query.
 *
 * @param db - The client / クライアント
 * @param ids - Note ids to read / 読むノートの id
 * @param ws - The request's workspace / 要求のワークスペース
 * @param taskId - The conversation's task, if any / 会話のタスク
 * @returns The rows found / 見つかった行
 */
export async function readRecheckRows(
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
function budgetPlan(plan: NoteMemoryPlan, results: Map<string, Checked | null>): NoteCandidate[] {
  const out: NoteCandidate[] = [];
  let taskTaken = 0;
  for (const c of plan.candidates) {
    if (out.length >= plan.limits.maxNotes) break;
    if (results.get(c.id) === null) continue;
    if (c.kind === 'task' && taskTaken >= plan.limits.maxTaskNotes) continue;
    out.push(c);
    if (c.kind === 'task') taskTaken += 1;
  }
  return out;
}

/**
 * The next rows to read, spending the budget in step-5 fill order: the plan's
 * unread task notes first; its unread keyword notes only with the rows left
 * after every later task note a failing one could still call on.
 */
function nextBatch(
  current: NoteCandidate[],
  plan: NoteMemoryPlan,
  fetched: Set<string>,
  room: number,
): NoteCandidate[] {
  const unread = current.filter((c) => !fetched.has(c.id));
  const tasks = unread.filter((c) => c.kind === 'task').slice(0, room);
  const laterTasks =
    tasks.length === 0
      ? 0
      : plan.candidates.filter((c) => c.kind === 'task' && !fetched.has(c.id)).length -
        tasks.length;
  const keywordRoom = Math.max(0, room - tasks.length - laterTasks);
  return [...tasks, ...unread.filter((c) => c.kind === 'keyword').slice(0, keywordRoom)];
}

/** (a)–(d) for one candidate against its re-read row. */
function check(
  c: NoteCandidate,
  row: RecheckRow | undefined,
  plan: NoteMemoryPlan,
  taskThemeId: number | null,
  lookup: PlacementLookup,
): Checked | null {
  if (!row || (row.workspaceId ?? null) !== plan.ws) return null;
  if (!isPassableContent(row.content) || excludedByPlacement(row)) return null;
  if (c.kind === 'task') {
    return (row.taskLinks ?? []).length > 0
      ? { kind: c.kind, row, queryCodes: c.queryCodes }
      : null;
  }
  if (!plan.index) return null; // keyword candidates only exist with an index
  const sameText = versionMark(row) === c.mark;
  const bonus = themeBonus(row, taskThemeId, lookup);
  if (sameText && bonus === c.bonus) return { kind: c.kind, row, queryCodes: c.queryCodes };
  // The text, the note's theme or the task's theme changed since the selection: measure again.
  const docCodes = sameText && c.codes ? c.codes : noteDocCodes(row.title, row.content);
  const rescored = scoreNote(plan.queries, docCodes, plan.index, bonus);
  return rescored.score >= plan.limits.threshold
    ? { kind: c.kind, row, queryCodes: rescored.queryCodes }
    : null;
}

/**
 * Steps 5–6: re-read and check in budget order until the plan holds.
 *
 * @param db - The client / クライアント
 * @param plan - planNoteMemory's result / 候補の計画
 * @param taskThemeId - The task's effective theme now (b(n)); null = no bonus / 現時点のタスクの有効テーマ
 * @param deps - Test injections / テスト用の差し替え
 * @returns The notes that passed, the placement rows read, and the read count / 通過したノート・参照表・読みの回数
 */
export async function lazyRecheck(
  db: PrismaInstance,
  plan: NoteMemoryPlan,
  taskThemeId: number | null,
  deps: NoteMemoryDeps,
): Promise<{ chosen: Checked[]; lookup: PlacementLookup; reads: number }> {
  const rows = new Map<string, RecheckRow>();
  const fetched = new Set<string>();
  const results = new Map<string, Checked | null>();
  const lookup = emptyLookup();
  let reads = 0;
  for (;;) {
    const current = budgetPlan(plan, results);
    const room = Math.max(0, RECHECK_PREFETCH - fetched.size);
    // Past the shared budget a candidate is never confirmed, so it is never passed.
    if (room === 0) for (const c of current) if (!fetched.has(c.id)) results.set(c.id, null);
    const batch = nextBatch(current, plan, fetched, room);
    if (batch.length > 0) {
      if (reads === 0) await deps.beforeRecheck?.(current.map((c) => c.id));
      const found = await readRecheckRows(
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
          themeIds: [...ids('themeId'), ...(taskThemeId !== null ? [taskThemeId] : [])],
          categoryIds: ids('categoryId'),
          folderIds: ids('folderId'),
        }),
      );
    }
    for (const c of current) {
      if (fetched.has(c.id) && !results.has(c.id)) {
        results.set(c.id, check(c, rows.get(c.id), plan, taskThemeId, lookup));
      }
    }
    if (current.every((c) => results.get(c.id))) {
      return { chosen: current.map((c) => results.get(c.id) as Checked), lookup, reads };
    }
  }
}
