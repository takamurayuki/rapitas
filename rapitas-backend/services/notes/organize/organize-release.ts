/**
 * OrganizeRelease
 *
 * What a person's placement change does to the folder organizer's records
 * (nav78 §3.2 人の操作との連動): the organizer's "I put this here" record and
 * the note's carry-over record are dropped, inside the caller's transaction,
 * together with the write that sets `organizeExempt`. The delete paths
 * (folder, category, theme) also get the helpers that keep "the notes moved"
 * and "the notes released" the same set under concurrent writes, and the
 * organizer's own empty-folder clean-up gets its (different) carry-over rule.
 *
 * Kept free of the organizer's run code on purpose: note-write, the folder
 * delete, the theme delete and the category delete import only this.
 */
import type { PrismaInstance, PrismaTx } from '../note-record';
import { ConflictError } from '../../../middleware/error-handler';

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
 * The organizer's own clean-up of an empty folder it created (§3.5 後始末):
 * the carry-over rows bound for it lose their destination and seed, and a row
 * left with no failure history is deleted. Not for a person's folder delete —
 * see dropCarryoversBoundFor.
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

/**
 * A person's folder delete (§3.2): every carry-over row whose destination is
 * that folder is deleted, failure history included — the split group it
 * continued was rejected with the folder.
 *
 * @param tx - The transaction / トランザクション
 * @param workspaceId - The folder's workspace / フォルダのワークスペース
 * @param folderId - The folder being deleted / 削除するフォルダ
 */
export async function dropCarryoversBoundFor(
  tx: PrismaTx,
  workspaceId: number | null,
  folderId: number,
): Promise<void> {
  await tx.noteOrganizeCarryover.deleteMany({ where: { workspaceId, folderId } });
}

/** The notes under a deleted holder changed while the delete ran; the transaction is retried. */
export class PlacementChangedError extends Error {
  constructor() {
    super('notes moved while the delete ran');
    this.name = 'PlacementChangedError';
  }
}

/**
 * Send every note matching `where` (the notes under a folder / category being
 * deleted) to 未分類 with organizeExempt, and release exactly those notes.
 *
 * NOTE: the move is keyed on the ids just read and must hit all of them, so
 * the released set is the moved set (review stage2-B must-fix 2). A note that
 * left meanwhile, or one that arrived after the read, fails the count or the
 * caller's empty-holder delete and the transaction is retried.
 *
 * @param tx - The transaction / トランザクション
 * @param where - The notes under the holder, with the workspace / 対象ノートの条件
 * @param clear - The placement column to clear / 空にする配置の列
 * @returns The ids moved / 移したノートの ID
 * @throws {PlacementChangedError} when the move did not hit every id read / 読んだ全件を移せなかったとき
 */
export async function moveOutExempt(
  tx: PrismaTx,
  where: Record<string, unknown>,
  clear: { folderId: null } | { categoryId: null },
): Promise<string[]> {
  const ids = ((await tx.note.findMany({ where, select: { id: true } })) as { id: string }[]).map(
    (n) => n.id,
  );
  if (ids.length === 0) return [];
  const moved = await tx.note.updateMany({
    where: { ...where, id: { in: ids } },
    data: { ...clear, organizeExempt: true },
  });
  if (moved.count !== ids.length) throw new PlacementChangedError();
  await releaseFromOrganizer(tx, ids);
  return ids;
}

const DELETE_ATTEMPTS = 3;

/**
 * Run a delete that moves notes out of a holder as one Serializable
 * transaction, retried when the holder's notes changed under it — the
 * function's own PlacementChangedError, or PostgreSQL's serialization failure
 * (P2034) when a note was filed into the holder after the snapshot, which the
 * FK's SetNull would otherwise send to 未分類 unmarked.
 *
 * @param db - Client / クライアント
 * @param fn - The delete / 削除の本体
 * @returns What `fn` returned / fn の戻り値
 * @throws {ConflictError} placement_changed (409) when every attempt lost a race / すべての試行で競合したとき
 */
export async function deleteWithPlacementRetry<T>(
  db: PrismaInstance,
  fn: (tx: PrismaTx) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return (await db.$transaction((tx: PrismaTx) => fn(tx), {
        isolationLevel: 'Serializable',
      })) as T;
    } catch (error) {
      const raced =
        error instanceof PlacementChangedError ||
        (error as { code?: unknown } | null)?.code === 'P2034';
      if (!raced) throw error;
      if (attempt >= DELETE_ATTEMPTS) {
        throw new ConflictError('Notes moved while deleting; try again', 'placement_changed');
      }
    }
  }
}
