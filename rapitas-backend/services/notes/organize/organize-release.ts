/**
 * OrganizeRelease
 *
 * What a person's placement change does to the folder organizer's records
 * (nav78 §3.2 人の操作との連動): the organizer's "I put this here" record and
 * the note's carry-over record are dropped, inside the caller's transaction,
 * together with the write that sets `organizeExempt`. A folder delete also
 * detaches the carry-over rows bound for that folder.
 *
 * Kept free of the organizer's run code on purpose: note-write, the folder
 * delete, the theme delete and the category delete import only this.
 *
 * Not responsible for setting `organizeExempt` — each caller writes it in the
 * same updateMany as its move.
 */
import type { PrismaTx } from '../note-record';

/**
 * Drop the organizer's placement record and carry-over record of these notes.
 * Call it inside the transaction that moves them.
 *
 * @param tx - The transaction / トランザクション
 * @param noteIds - The notes a person (or a delete) just placed / 人の操作で配置が変わったノート
 */
export async function releaseFromOrganizer(tx: PrismaTx, noteIds: string[]): Promise<void> {
  if (noteIds.length === 0) return;
  await tx.noteAutoOrganization.deleteMany({ where: { noteId: { in: noteIds } } });
  await tx.noteOrganizeCarryover.deleteMany({ where: { noteId: { in: noteIds } } });
}

/**
 * Detach the carry-over rows whose destination is this folder (the remainder
 * of a split group): the destination and seed are cleared, and a row left
 * with no failure history is deleted. Call it inside the transaction that
 * deletes the folder (§3.2) or removes an empty one (§3.5 後始末).
 *
 * @param tx - The transaction / トランザクション
 * @param workspaceId - The folder's workspace / フォルダのワークスペース
 * @param folderId - The folder going away / 消えるフォルダ
 */
export async function detachCarryoversFromFolder(
  tx: PrismaTx,
  workspaceId: number | null,
  folderId: number,
): Promise<void> {
  await tx.noteOrganizeCarryover.deleteMany({ where: { workspaceId, folderId, failCount: 0 } });
  await tx.noteOrganizeCarryover.updateMany({
    where: { workspaceId, folderId },
    data: { folderId: null, seedNoteId: null },
  });
}
