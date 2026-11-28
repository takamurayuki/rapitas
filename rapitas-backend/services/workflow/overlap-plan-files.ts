/**
 * overlap-plan-files
 *
 * Decides which files a plan claims, for the overlap checks (parallel safety,
 * open-PR scope at selection, and the implement-time overlap guard).
 * Not responsible for plan-deviation enforcement, which reads the declaration itself.
 */
import { parsePlanFiles } from '../agents/verification/scope-check';
import { parsePlanDeclaration } from './plan-deviation/declaration-parser';

/**
 * The files a plan claims: its `json:plan-declaration` files when it declares any,
 * otherwise every file path its text mentions.
 *
 * @param plan - plan.md text / plan.md の内容
 * @returns Claimed file paths (may contain globs from the declaration) / 計画が触るファイル
 */
export function overlapPlanFiles(plan: string | null | undefined): string[] {
  if (!plan) return [];
  // NOTE: Prose names files a plan will NOT touch ("保護パスと prisma/schema/ は変更しません"),
  // and counting those made one plan collide with every other task (2026-11-29). The fence
  // is the plan's own scope claim — scope-check holds the implementation to it — so trust it.
  const { declaration, source } = parsePlanDeclaration(plan);
  if (source === 'fence' && declaration.files.length > 0) return [...declaration.files];
  return parsePlanFiles(plan);
}
