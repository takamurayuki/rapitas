/**
 * requirement-intake-theme-trigger
 *
 * Runs the requirement intake for exactly one theme, for callers that know which
 * theme just moved (theme creation, task completion). It never throws. Not
 * responsible for what gets filed — requirement-intake-job.ts decides that.
 */
import { createLogger } from '../../config/logger';
import type { IntakeOutcome } from './requirement-intake-outcome';
import type { RequirementIntakeDeps } from './requirement-intake-types';

const log = createLogger('scheduling:requirement-intake-trigger');

/**
 * File the next tasks of one theme.
 *
 * @param themeId - The only theme to read / 対象テーマ
 * @param base - Collaborators (defaults to the real environment) / 依存
 * @returns The theme's outcome, or null when it was not scanned or failed / 結果
 */
export async function runRequirementIntakeForTheme(
  themeId: number,
  base?: RequirementIntakeDeps,
): Promise<IntakeOutcome | null> {
  try {
    // NOTE: Imported lazily so that mounting the theme routes does not load the job's graph.
    const [{ runRequirementIntakeJob }, { defaultRequirementIntakeDeps }] = await Promise.all([
      import('./requirement-intake-job'),
      import('./requirement-intake-defaults'),
    ]);
    const deps = base ?? defaultRequirementIntakeDeps(themeId);
    let outcome: IntakeOutcome | null = null;
    await runRequirementIntakeJob({
      ...deps,
      listThemes: async () => (await deps.listThemes()).filter((t) => t.id === themeId),
      reportOutcome: async (result) => {
        outcome = result;
        await deps.reportOutcome?.(result);
      },
    });
    return outcome;
  } catch (err) {
    log.warn({ err, themeId }, 'Requirement intake for theme failed (non-fatal)');
    return null;
  }
}

/**
 * Start the intake of one theme without waiting for it.
 *
 * @param themeId - Theme to scan / 対象テーマ
 */
export function launchRequirementIntakeForTheme(themeId: number): void {
  void runRequirementIntakeForTheme(themeId);
}
