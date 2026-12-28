/**
 * RoadmapCommitCategory
 *
 * Finding or creating the category a new roadmap theme is filed under.
 * Choosing the category is `roadmap-category.ts`'s job, not this one's.
 */
import { prisma } from '../../config/database';
import { normalizeCategoryIcon, normalizeCategoryName } from './roadmap-category';

/** The category a new theme goes under, as the approved plan states it. */
export type ApprovedCategory =
  | { kind: 'existing'; id: number; name?: string }
  | { kind: 'new'; name: string; icon?: string };

/**
 * The category id for a new theme, creating the category if the plan said to.
 * A category of the same name is reused, and existing rows are never changed.
 *
 * @param choice - The approved category / 承認されたカテゴリ
 * @returns The id, or null for no category / カテゴリID（無ければ null）
 */
export async function resolveCategoryId(
  choice: ApprovedCategory | undefined,
): Promise<number | null> {
  // No category on screen means none is created or read.
  if (!choice) return null;
  if (choice.kind === 'existing') {
    const found = await prisma.category.findFirst({
      where: { id: choice.id },
      select: { id: true },
    });
    if (found) return found.id;
  } else {
    // NOTE: The payload is not trusted: the name and icon are checked again here.
    const name = normalizeCategoryName(choice.name);
    if (name) {
      const all = await prisma.category.findMany({
        select: { id: true, name: true, sortOrder: true },
        orderBy: { id: 'asc' },
      });
      const same = all.find((c) => c.name.trim() === name);
      if (same) return same.id;
      const sortOrder = Math.max(-1, ...all.map((c) => c.sortOrder)) + 1;
      const icon = normalizeCategoryIcon(choice.icon);
      const made = await prisma.category.create({ data: { name, icon, sortOrder } });
      return made.id;
    }
  }
  const learning = await prisma.category.findFirst({
    where: { isDefault: true, mode: 'learning' },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return learning?.id ?? null;
}
