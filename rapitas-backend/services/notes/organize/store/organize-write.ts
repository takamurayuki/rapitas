/**
 * OrganizeWrite
 *
 * The folder organizer's own writes (nav78 §3.5 1件の書き込み, 後始末):
 *
 * - One move: a conditional `updateMany` that re-checks the §3.1 target rule
 *   and the folderId / updatedAt read at evaluation time, writes only
 *   `folderId` plus that same `updatedAt` (so @updatedAt does not advance and
 *   `version` is untouched), and — in the same transaction — creates or
 *   updates the NoteAutoOrganization record and drops the carry-over row.
 *   Zero rows matched means a person (or anything else) got there first: the
 *   move is skipped, never forced.
 * - Removing a folder this run created that ended up empty.
 *
 * Never goes through saveNote or placement-write: those are the client paths
 * whose moves set organizeExempt (§3.2 整理自身の書き込み).
 */
import type { PrismaInstance, PrismaTx } from '../../note-record';
import { detachCarryoversFromFolder } from '../organize-release';
import { targetWhere, type SnapshotNote } from './organize-snapshot';

/** One move the run writes. */
export interface MoveRequest {
  note: SnapshotNote;
  toFolderId: number;
  /** True when the organizer created the destination for this note's group. */
  folderCreated: boolean;
  runId: number;
  now: Date;
}

/**
 * Write one move.
 *
 * @param db - Client / クライアント
 * @param workspaceId - The workspace / ワークスペース
 * @param move - The move / 移動
 * @returns 'moved', or 'skipped' when the condition no longer held / 結果
 * @throws when the database refused the write (counted as a failure by the run) / 書き込みの例外
 */
export async function writeMove(
  db: PrismaInstance,
  workspaceId: number | null,
  move: MoveRequest,
): Promise<'moved' | 'skipped'> {
  const { note, toFolderId, folderCreated, runId, now } = move;
  return (await db.$transaction(async (tx: PrismaTx) => {
    // A note in a folder is the organizer's to move only while its record
    // still names that folder (§3.1 condition 8).
    if (note.folderId !== null) {
      const record = await tx.noteAutoOrganization.findFirst({
        where: { noteId: note.id, folderId: note.folderId },
        select: { noteId: true },
      });
      if (!record) return 'skipped';
    }
    const updated = await tx.note.updateMany({
      where: {
        id: note.id,
        workspaceId,
        folderId: note.folderId,
        updatedAt: note.updatedAt,
        ...targetWhere(),
      },
      // NOTE: updatedAt is written back as read so @updatedAt does not move
      // (§3.5): an organizer move is not an edit, and the content-conditional
      // write keyed on updatedAt (version NULL rows) must not see a conflict.
      data: { folderId: toFolderId, updatedAt: note.updatedAt },
    });
    if (updated.count !== 1) return 'skipped';
    const record = { folderId: toFolderId, folderCreated, runId, organizedAt: now };
    const kept = await tx.noteAutoOrganization.updateMany({
      where: { noteId: note.id },
      data: record,
    });
    if (kept.count === 0) {
      await tx.noteAutoOrganization.create({ data: { ...record, noteId: note.id, workspaceId } });
    }
    await tx.noteOrganizeCarryover.deleteMany({ where: { noteId: note.id } });
    return 'moved';
  })) as 'moved' | 'skipped';
}

/**
 * Remove a folder this run created if it is still empty (§3.5 フォルダを作った
 * が移動できなかった場合). The emptiness check, the carry-over detach and the
 * delete are one transaction, so a note a person put in meanwhile keeps it.
 *
 * @param db - Client / クライアント
 * @param workspaceId - The workspace / ワークスペース
 * @param folderId - The folder / フォルダ
 * @returns true when the folder was removed / 消したら true
 */
export async function removeIfEmpty(
  db: PrismaInstance,
  workspaceId: number | null,
  folderId: number,
): Promise<boolean> {
  return (await db.$transaction(async (tx: PrismaTx) => {
    const inside = await tx.note.findFirst({
      where: { workspaceId, folderId },
      select: { id: true },
    });
    if (inside) return false;
    await detachCarryoversFromFolder(tx, workspaceId, folderId);
    await tx.noteAutoOrganization.deleteMany({ where: { workspaceId, folderId } });
    await tx.noteFolder.deleteMany({ where: { id: folderId, workspaceId } });
    return true;
  })) as boolean;
}
