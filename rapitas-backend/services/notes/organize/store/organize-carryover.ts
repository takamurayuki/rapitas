/**
 * OrganizeCarryover
 *
 * The folder organizer's per-note carry-over records (nav78 §3.5 持ち越しの記録):
 * validating every row at the start of a run, writing a split group's
 * remainder, raising a note's failure history, and dropping a row.
 *
 * A row is never a scan cursor — only "this note's group continues in folder
 * F" and "this note's move failed N runs in a row".
 *
 * Not responsible for the run's order or budgets — see organize-run.
 */
import type { PrismaInstance } from '../../note-record';
import { HOLD_FAIL_COUNT, HOLD_MS, ORGANIZE_THRESHOLD } from '../organize-config';
import {
  failureMark,
  targetKind,
  type CarryoverRow,
  type OrganizeSnapshot,
  type SnapshotNote,
} from './organize-snapshot';

/** A split group's remainder that continues into its folder this run. */
export interface Continuation {
  noteId: string;
  folderId: number;
  seedNoteId: string;
  /** The row's runId, the order continuations are written in. */
  runId: number;
}

/** What the start-of-run validation decided. */
export interface CarryoverState {
  continuations: Continuation[];
  /** Notes held after repeated failures (§3.5 保留). */
  held: Set<string>;
  /** failCount ≥ 1 per note: these moves go to the second half. */
  failCounts: Map<string, number>;
}

/**
 * Validate every carry-over row of the snapshot (§3.5 実行の最初の検証) and
 * write what that changes: a row whose note is no longer a target is deleted;
 * a continuation whose note, folder, seed or similarity no longer holds is
 * detached (and deleted when it keeps no failure history).
 *
 * @param db - Client / クライアント
 * @param snapshot - The run's snapshot / スナップショット
 * @param simToSeed - sim(seed, note) on current content / 種との一致度
 * @param now - The run's clock / 現在時刻
 * @returns Continuations, held notes and failure counts / 継続・保留・失敗回数
 */
export async function validateCarryovers(
  db: PrismaInstance,
  snapshot: OrganizeSnapshot,
  simToSeed: (seedId: string, noteId: string) => number,
  now: Date,
): Promise<CarryoverState> {
  const notes = new Map(snapshot.notes.map((n) => [n.id, n]));
  const state: CarryoverState = { continuations: [], held: new Set(), failCounts: new Map() };
  for (const row of snapshot.carryovers) {
    const note = notes.get(row.noteId);
    if (!note || targetKind(note, snapshot) === null) {
      await db.noteOrganizeCarryover.deleteMany({ where: { noteId: row.noteId } });
      continue;
    }
    if (row.folderId !== null) {
      if (continues(row, note, snapshot, simToSeed)) {
        state.continuations.push({
          noteId: row.noteId,
          folderId: row.folderId,
          seedNoteId: row.seedNoteId as string,
          runId: row.runId,
        });
      } else if (row.failCount === 0) {
        await db.noteOrganizeCarryover.deleteMany({ where: { noteId: row.noteId } });
        continue;
      } else {
        await db.noteOrganizeCarryover.updateMany({
          where: { noteId: row.noteId },
          data: { folderId: null, seedNoteId: null },
        });
      }
    }
    if (row.failCount >= 1) state.failCounts.set(row.noteId, row.failCount);
    if (isHeld(row, note, now)) state.held.add(row.noteId);
  }
  // A held note is planned nowhere, continuation included.
  state.continuations = state.continuations.filter((c) => !state.held.has(c.noteId));
  return state;
}

function continues(
  row: CarryoverRow,
  note: SnapshotNote,
  snapshot: OrganizeSnapshot,
  simToSeed: (seedId: string, noteId: string) => number,
): boolean {
  if (note.folderId !== null || row.seedNoteId === null || row.seedNoteId === note.id) return false;
  if (!snapshot.folders.some((f) => f.id === row.folderId)) return false;
  const seed = snapshot.notes.find((n) => n.id === row.seedNoteId);
  if (!seed || seed.folderId !== row.folderId) return false;
  if (snapshot.records.get(seed.id)?.folderId !== row.folderId) return false;
  return simToSeed(seed.id, note.id) >= ORGANIZE_THRESHOLD;
}

/** Held: failed HOLD_FAIL_COUNT runs in a row, unchanged since, within HOLD_MS. */
function isHeld(row: CarryoverRow, note: SnapshotNote, now: Date): boolean {
  if (row.failCount < HOLD_FAIL_COUNT || !row.lastFailedAt) return false;
  if (row.failedAtVersion !== failureMark(note)) return false;
  return now.getTime() - new Date(row.lastFailedAt).getTime() < HOLD_MS;
}

/**
 * Raise a note's failure history (§3.5 書く時 (b) and (c)). A separate write
 * from the failed move; if it fails too, nothing is recorded.
 *
 * @param db - Client / クライアント
 * @param workspaceId - The workspace / ワークスペース
 * @param note - The note whose move threw or whose seed write was skipped / 失敗したノート
 * @param runId - This run / 実行ID
 * @param now - The run's clock / 現在時刻
 * @returns true when recorded / 記録できたら true
 */
export async function recordFailure(
  db: PrismaInstance,
  workspaceId: number | null,
  note: SnapshotNote,
  runId: number,
  now: Date,
): Promise<boolean> {
  try {
    const existing = (await db.noteOrganizeCarryover.findFirst({
      where: { noteId: note.id },
      select: { failCount: true },
    })) as { failCount: number } | null;
    const data = { lastFailedAt: now, failedAtVersion: failureMark(note), runId };
    if (existing) {
      await db.noteOrganizeCarryover.updateMany({
        where: { noteId: note.id },
        data: { ...data, failCount: existing.failCount + 1 },
      });
    } else {
      await db.noteOrganizeCarryover.create({
        data: { ...data, noteId: note.id, workspaceId, failCount: 1 },
      });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Record a started group's unwritten notes as its remainder (§3.5 書く時 (a)),
 * keeping any failure history already on the row.
 *
 * @param db - Client / クライアント
 * @param workspaceId - The workspace / ワークスペース
 * @param noteIds - The unwritten notes / 書かなかったノート
 * @param folderId - The group's folder / まとまりのフォルダ
 * @param seedNoteId - The group's seed / 種のノート
 * @param runId - This run / 実行ID
 * @returns How many rows could not be written / 書けなかった件数
 */
export async function writeSplitRemainder(
  db: PrismaInstance,
  workspaceId: number | null,
  noteIds: string[],
  folderId: number,
  seedNoteId: string,
  runId: number,
): Promise<number> {
  let failed = 0;
  for (const noteId of noteIds) {
    try {
      const updated = await db.noteOrganizeCarryover.updateMany({
        where: { noteId },
        data: { folderId, seedNoteId, runId },
      });
      if (updated.count === 0) {
        await db.noteOrganizeCarryover.create({
          data: { noteId, workspaceId, folderId, seedNoteId, runId },
        });
      }
    } catch {
      failed += 1;
    }
  }
  return failed;
}

/**
 * Drop a note's carry-over row (a move skipped because its condition no
 * longer held, §3.5 消す時).
 *
 * @param db - Client / クライアント
 * @param noteId - The note / ノート
 */
export async function dropCarryover(db: PrismaInstance, noteId: string): Promise<void> {
  try {
    await db.noteOrganizeCarryover.deleteMany({ where: { noteId } });
  } catch {
    // A row left behind is re-validated at the start of the next run.
  }
}
