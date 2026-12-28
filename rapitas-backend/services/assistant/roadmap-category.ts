/**
 * RoadmapCategory
 *
 * Which category a proposed theme goes under: the icons a new category may
 * use, and the checking of what the model chose.
 *
 * Nothing here touches a database; creating the category is `roadmap-commit.ts`.
 */
// NOTE: Types only. `roadmap-prompts.ts` reads the icon list while it loads,
// so a runtime import here would close an import cycle.
import type { CategoryRef, NamedRef } from './roadmap-prompts';
import type { CategoryChoice, Placement } from './roadmap-types';

/** The only icons a category ラピ creates may carry. */
export const CATEGORY_ICON_CHOICES = [
  'Folder',
  'BookOpen',
  'GraduationCap',
  'Award',
  'Briefcase',
  'Heart',
  'Dumbbell',
  'Wallet',
  'Plane',
  'Music',
  'Home',
  'Users',
];

/** Same cap as the draft's other titles (`MAX_TITLE`). */
const MAX_CATEGORY_NAME = 120;

/**
 * The name a new category would be stored and matched under.
 *
 * @param value - What was proposed / 提案された名前
 * @returns The trimmed, capped name, or '' when unusable / 使える名前（無ければ空文字）
 */
export function normalizeCategoryName(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, MAX_CATEGORY_NAME) : '';
}

/**
 * Keep an icon only when it is one of the choices.
 *
 * @param value - What was proposed / 提案されたアイコン名
 * @returns A listed icon, `Folder` otherwise / 一覧にあるアイコン名
 */
export function normalizeCategoryIcon(value: unknown): string {
  return typeof value === 'string' && CATEGORY_ICON_CHOICES.includes(value) ? value : 'Folder';
}

/** The default learning category, where an undecided theme goes. */
function learningDefault(categories: CategoryRef[]): CategoryChoice | undefined {
  const found = categories
    .filter((c) => c.isDefault && c.mode === 'learning')
    .sort((a, b) => a.id - b.id)[0];
  return found && { kind: 'existing', id: found.id, name: found.name };
}

/**
 * Check the model's category against the ones that exist.
 *
 * @param raw - The model's `category` value / モデルが返した category
 * @param categories - Existing categories / 既存のカテゴリ
 * @returns A usable choice, or undefined when there is nowhere to put it / 使える指定
 */
export function resolveCategoryChoice(
  raw: unknown,
  categories: CategoryRef[],
): CategoryChoice | undefined {
  const choice = (raw ?? {}) as { kind?: unknown; id?: unknown; name?: unknown; icon?: unknown };

  if (choice.kind === 'existing') {
    const found = categories.find((c) => c.id === choice.id);
    if (found) return { kind: 'existing', id: found.id, name: found.name };
  }
  const name = choice.kind === 'new' ? normalizeCategoryName(choice.name) : '';
  if (name) {
    const same = categories.filter((c) => c.name.trim() === name).sort((a, b) => a.id - b.id)[0];
    if (same) return { kind: 'existing', id: same.id, name: same.name };
    return { kind: 'new', name, icon: normalizeCategoryIcon(choice.icon) };
  }
  return learningDefault(categories);
}

/**
 * Put the category on a theme placement, so the screen can show it.
 *
 * @param placement - The resolved theme placement / 解決済みのテーマの置き場所
 * @param raw - The model's `themeChoice` / モデルが返した themeChoice
 * @param themes - Existing themes / 既存のテーマ
 * @param categories - Existing categories / 既存のカテゴリ
 * @returns The placement, with a category when one applies / カテゴリを付けた置き場所
 */
export function attachCategory(
  placement: Placement,
  raw: unknown,
  themes: NamedRef[],
  categories: CategoryRef[],
): Placement {
  if (placement.kind === 'existing') {
    const theme = themes.find((t) => t.id === placement.id);
    if (!theme?.categoryId || !theme.categoryName) return placement;
    const category = { kind: 'existing' as const, id: theme.categoryId, name: theme.categoryName };
    return { ...placement, category };
  }
  if (placement.kind !== 'new' || !placement.name) return placement;
  const category = resolveCategoryChoice((raw as { category?: unknown })?.category, categories);
  return category ? { ...placement, category } : placement;
}
