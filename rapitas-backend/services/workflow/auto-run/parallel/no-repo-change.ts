/**
 * no-repo-change
 *
 * The one reading of a plan's "changes no repository file" declaration (task
 * 1830) shared by the parallel judgements. It reads only the declaration fence,
 * never prose, and is not responsible for catching a false declaration.
 */
import { parsePlanDeclaration } from '../../plan-deviation/declaration-parser';

/** What a plan says about changing the repository. */
export interface NoRepoChange {
  /** Declares no change: it cannot overlap anything. / 変更しないと宣言 */
  exempt: boolean;
  /** Declared it but named files too, so judged as usual. / 矛盾した宣言 */
  conflict: boolean;
}

/**
 * Read the declaration of a plan.
 *
 * @param plan - plan.md text / 計画本文
 * @returns Both false without the field / 欄が無ければ両方 false
 */
export function readNoRepoChange(plan: string | null | undefined): NoRepoChange {
  const { declaration } = parsePlanDeclaration(plan);
  return {
    exempt: declaration.noRepoChange === true,
    conflict: declaration.noRepoChangeConflict === true,
  };
}

/**
 * Name a contradictory declaration in a hold's detail, so the held row says why
 * the plan was not exempted.
 *
 * @param hold - Hold about to be recorded / 記録する保留
 * @param conflict - Whether the declaration contradicts itself / 矛盾の有無
 * @returns The hold, noted when contradictory / 矛盾なら注記した保留
 */
export function noteContradiction<T extends { detail: string }>(hold: T, conflict: boolean): T {
  if (!conflict) return hold;
  // Prefixed: the held row keeps only the start of the detail.
  return { ...hold, detail: `contradictory repositoryChanges declaration ignored; ${hold.detail}` };
}
