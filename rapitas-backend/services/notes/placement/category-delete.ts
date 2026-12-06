/**
 * CategoryDelete
 *
 * Deleting a category together with what happens to the notes placed
 * directly under it (nav78 §3.2): in one transaction, those notes are moved
 * to 未分類 explicitly — not left to the foreign key's SetNull, which gives
 * no chance to mark them — with `organizeExempt` set in the same write, the
 * folder organizer's records of exactly those notes are dropped, and then the
 * category is deleted. Themes under the category keep their notes; the FK
 * clears the theme's categoryId as before.
 *
 * Inside the transaction only findMany / findFirst / updateMany / deleteMany
 * are used: the workspace extension cannot emulate a unique operation there.
 *
 * Not responsible for the route's other concerns (the default-category setting).
 */
import type { PrismaInstance, PrismaTx } from '../note-record';
import { invalidateNoteLexicalIndex } from '../memory/note-lexical-index';
import {
  PlacementChangedError,
  deleteWithPlacementRetry,
  moveOutExempt,
} from '../organize/organize-release';
import { NotFoundError } from '../../../middleware/error-handler';

/** The category being deleted, as the route read it. */
export interface DeletedCategory {
  id: number;
  workspaceId?: number | null;
}

/**
 * Delete a category, sending the notes directly under it to 未分類 first.
 *
 * @param db - Client / クライアント
 * @param category - The category, already found in the request's scope / 削除するカテゴリ
 * @returns How many notes moved to 未分類 / 未分類へ移したノート数
 * @throws {NotFoundError} when the category was already gone (nothing deleted) / 既に削除されていたとき
 * @throws {ConflictError} placement_changed (409) when notes kept being placed under it / 削除中にノートが入り続けたとき
 */
export async function deleteCategoryWithNotes(
  db: PrismaInstance,
  category: DeletedCategory,
): Promise<number> {
  const ws = category.workspaceId ?? null;
  const moved = await deleteWithPlacementRetry(db, async (tx: PrismaTx) => {
    const ids = await moveOutExempt(
      tx,
      { categoryId: category.id, workspaceId: ws },
      { categoryId: null },
    );
    // NOTE: the delete re-checks that no note is left under the category, so
    // one placed after the move is not sent to 未分類 by the FK's SetNull
    // without its mark (review stage2-B must-fix 2). Every workspace's notes
    // count: the FK is categoryId alone, so another workspace's note left
    // under it would be SetNull'd unmarked.
    const gone = await tx.category.deleteMany({
      where: { id: category.id, notes: { none: {} } },
    });
    if (gone.count === 1) return ids.length;
    // NOTE: zero rows deleted is never a success (review stage2-B must-fix 4),
    // as the unique delete this replaced threw when the row was missing.
    const still = await tx.category.findFirst({ where: { id: category.id }, select: { id: true } });
    if (still) throw new PlacementChangedError();
    throw new NotFoundError('Category not found');
  });
  // Its notes moved to 未分類; ラピ's note index is dropped like on any move (nav78 §2.3).
  invalidateNoteLexicalIndex(ws);
  return moved;
}
