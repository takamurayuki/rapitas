/**
 * OrganizeWrite
 *
 * The folder organizer's own writes (nav78 §3.5 1件の書き込み, 後始末):
 *
 * - One move: a conditional `updateMany` that re-checks the §3.1 target rule
 *   — condition 8 included, as a relation filter on the note's
 *   NoteAutoOrganization row — and the folderId / updatedAt read at
 *   evaluation time, writes only `folderId` plus that same `updatedAt` (so
 *   @updatedAt does not advance and `version` is untouched), and — in the
 *   same transaction — creates or updates the NoteAutoOrganization record and
 *   drops the carry-over row. Zero rows matched, or a record that no longer
 *   names the folder the note was read in, means someone else got there
 *   first: the move is skipped, never forced.
 * - Settling a folder this run created: it stays only when at least
 *   MIN_GROUP_SIZE of the organizer's notes are in it; an emptier one is
 *   removed and the notes it holds go back to 未分類 with their records.
 *
 * Never goes through saveNote or placement-write: those are the client paths
 * whose moves set organizeExempt (§3.2 整理自身の書き込み).
 */
import type { PrismaInstance, PrismaTx } from '../../note-record';
import { MIN_GROUP_SIZE } from '../organize-config';
import { detachCarryoversFromFolder } from '../organize-release';
import { placedByOrganizerWhere, targetWhere, type SnapshotNote } from './organize-snapshot';

/** One move the run writes. */
export interface MoveRequest {
  note: SnapshotNote;
  toFolderId: number;
  /** True when the organizer created the destination for this note's group. */
  folderCreated: boolean;
  runId: number;
  now: Date;
}

/** Thrown inside a transaction to roll it back when a re-check fails. */
class RecheckFailed extends Error {
  constructor() {
    super('organizer re-check failed');
    this.name = 'OrganizeRecheckFailed';
  }
}

function isWriteConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'P2034';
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
  try {
    return (await db.$transaction(async (tx: PrismaTx) => {
      // NOTE: condition 8 rides on the note's own conditional update (review
      // stage2-A must-fix 1). A separate read before it could not stop a
      // record that changed between that read and the write.
      const updated = await tx.note.updateMany({
        where: {
          id: note.id,
          workspaceId,
          folderId: note.folderId,
          updatedAt: note.updatedAt,
          ...targetWhere(),
          ...placedByOrganizerWhere(note.folderId),
        },
        // NOTE: updatedAt is written back as read so @updatedAt does not move
        // (§3.5): an organizer move is not an edit, and the content-conditional
        // write keyed on updatedAt (version NULL rows) must not see a conflict.
        data: { folderId: toFolderId, updatedAt: note.updatedAt },
      });
      if (updated.count !== 1) return 'skipped';
      const record = { folderId: toFolderId, folderCreated, runId, organizedAt: now };
      if (note.folderId !== null) {
        // The record is rewritten only while it still names the folder the
        // note was read in; the row lock this takes keeps condition 8 true up
        // to the commit. Anything else rolls the move back as a skip.
        const kept = await tx.noteAutoOrganization.updateMany({
          where: { noteId: note.id, folderId: note.folderId },
          data: record,
        });
        if (kept.count !== 1) throw new RecheckFailed();
      } else {
        const kept = await tx.noteAutoOrganization.updateMany({
          where: { noteId: note.id },
          data: record,
        });
        if (kept.count === 0) {
          await tx.noteAutoOrganization.create({
            data: { ...record, noteId: note.id, workspaceId },
          });
        }
      }
      await tx.noteOrganizeCarryover.deleteMany({ where: { noteId: note.id } });
      return 'moved';
    })) as 'moved' | 'skipped';
  } catch (error) {
    if (error instanceof RecheckFailed) return 'skipped';
    throw error;
  }
}

/** What settling a folder this run created did. */
export interface FolderSettlement {
  /** The folder was deleted. */
  removed: boolean;
  /** The organizer's notes it held, put back in 未分類 (always empty unless removed). */
  reverted: string[];
}

const KEPT: FolderSettlement = { removed: false, reverted: [] };

/**
 * Settle a folder this run created (§3.5 フォルダを作ったが移動できなかった
 * 場合, 冪等性): it stays when it holds at least MIN_GROUP_SIZE notes, or any
 * note the organizer did not put there. Otherwise its notes (the organizer's,
 * at most MIN_GROUP_SIZE − 1) go back to 未分類 — their records dropped,
 * updatedAt kept — and the folder is deleted, with the carry-over rows bound
 * for it detached, all in one Serializable transaction. A note that no longer
 * meets the §3.1 target rule (e.g. linked to a task since its move) is not
 * put back, and then the folder stays as it is.
 *
 * NOTE: the delete itself re-checks that the folder holds no note of any
 * workspace (review stage2-A must-fix 2): a note filed between the read above and the delete
 * keeps the folder, instead of being sent to 未分類 by the FK's SetNull. On
 * PostgreSQL a filing that commits after this transaction's snapshot is
 * refused as a serialization failure (P2034), which also keeps the folder.
 *
 * @param db - Client / クライアント
 * @param workspaceId - The workspace / ワークスペース
 * @param folderId - The folder / フォルダ
 * @returns Whether it was removed, and which notes went back / 削除の有無と戻したノート
 */
export async function settleCreatedFolder(
  db: PrismaInstance,
  workspaceId: number | null,
  folderId: number,
): Promise<FolderSettlement> {
  const settle = async (tx: PrismaTx): Promise<FolderSettlement> => {
    const inside = (await tx.note.findMany({
      where: { workspaceId, folderId },
      select: { id: true, updatedAt: true },
    })) as { id: string; updatedAt: Date }[];
    const ours = (await tx.noteAutoOrganization.findMany({
      where: { workspaceId, folderId },
      select: { noteId: true },
    })) as { noteId: string }[];
    const ourIds = new Set(ours.map((r) => r.noteId));
    if (inside.length >= MIN_GROUP_SIZE || inside.some((n) => !ourIds.has(n.id))) return KEPT;
    for (const n of inside) {
      // NOTE: the put-back is a move of the organizer's like any other, so it
      // re-checks the §3.1 target rule too (review stage2 re-review A3): a seed
      // a person linked to a task (or re-placed) since its move stays where it
      // is, and the rollback keeps the folder with it.
      const back = await tx.note.updateMany({
        where: {
          id: n.id,
          workspaceId,
          folderId,
          updatedAt: n.updatedAt,
          ...targetWhere(),
          ...placedByOrganizerWhere(folderId),
        },
        data: { folderId: null, updatedAt: n.updatedAt },
      });
      if (back.count !== 1) throw new RecheckFailed();
    }
    await detachCarryoversFromFolder(tx, workspaceId, folderId);
    await tx.noteAutoOrganization.deleteMany({ where: { workspaceId, folderId } });
    // NOTE: emptiness is checked over every note, not this workspace's only
    // (review stage2 re-review A2): the FK is folderId alone, so a note of
    // another partition pointing here would be sent to its 未分類 by SetNull.
    const gone = await tx.noteFolder.deleteMany({
      where: { id: folderId, workspaceId, notes: { none: {} } },
    });
    if (gone.count !== 1) throw new RecheckFailed();
    return { removed: true, reverted: inside.map((n) => n.id) };
  };
  try {
    return (await db.$transaction((tx: PrismaTx) => settle(tx), {
      isolationLevel: 'Serializable',
    })) as FolderSettlement;
  } catch (error) {
    if (error instanceof RecheckFailed || isWriteConflict(error)) return KEPT;
    throw error;
  }
}
