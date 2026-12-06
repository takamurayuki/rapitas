/**
 * CategoryDelete
 *
 * Deleting a category together with what happens to the notes placed
 * directly under it (nav78 §3.2): in one transaction, those notes are moved
 * to 未分類 explicitly — not left to the foreign key's SetNull, which gives
 * no chance to mark them — with `organizeExempt` set in the same write, the
 * folder organizer's records of those notes are dropped, and then the
 * category is deleted. Themes under the category keep their notes; the FK
 * clears the theme's categoryId as before.
 *
 * Inside the transaction only findMany / updateMany / deleteMany are used:
 * the workspace extension cannot emulate a unique operation there.
 *
 * Not responsible for the route's other concerns (the default-category setting).
 */
import type { PrismaInstance, PrismaTx } from '../note-record';
import { invalidateNoteLexicalIndex } from '../memory/note-lexical-index';
import { releaseFromOrganizer } from '../organize/organize-release';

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
 */
export async function deleteCategoryWithNotes(
  db: PrismaInstance,
  category: DeletedCategory,
): Promise<number> {
  const ws = category.workspaceId ?? null;
  const moved = (await db.$transaction(async (tx: PrismaTx) => {
    const placed = (await tx.note.findMany({
      where: { categoryId: category.id, workspaceId: ws },
      select: { id: true },
    })) as { id: string }[];
    const result = await tx.note.updateMany({
      where: { categoryId: category.id, workspaceId: ws },
      data: { categoryId: null, organizeExempt: true },
    });
    await releaseFromOrganizer(
      tx,
      placed.map((n) => n.id),
    );
    await tx.category.deleteMany({ where: { id: category.id } });
    return result.count;
  })) as number;
  // Its notes moved to 未分類; ラピ's note index is dropped like on any move (nav78 §2.3).
  invalidateNoteLexicalIndex(ws);
  return moved;
}
