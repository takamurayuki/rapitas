/**
 * report-schema-paths
 *
 * The schema paths a task's plan commits to changing. A task that declares a
 * report changes nothing, so a schema file its plan only cites outside the
 * changed-files / new-files sections is not counted (task 1869).
 * Not responsible for holding or approving the plan.
 */
import { parsePlanFiles } from '../../agents/verification/scope-check';
import { selectDeclaredSchemaPaths } from '../protected-plan-paths';
import { readChangedSections } from '../schema-citation-only';
import { readReportDeclared } from './report-declaration';

/**
 * Schema paths of a plan, read according to the task's report declaration. The
 * declaration fence keeps its precedence over the body.
 *
 * NOTE: The declaration is read only when it would change the result. An
 * unreadable declaration, or sections that cannot be delimited, keep the
 * whole-body reading.
 *
 * @param taskId - Task owning the plan / 計画を持つタスク
 * @param planContent - plan.md text / plan.md の内容
 * @returns Schema paths that need the human override / 人の承認が要るスキーマのパス
 */
export async function selectTaskSchemaPaths(
  taskId: number,
  planContent: string,
): Promise<string[]> {
  const all = selectDeclaredSchemaPaths(planContent, parsePlanFiles);
  if (all.length === 0) return all;
  const narrowed = selectDeclaredSchemaPaths(planContent, (body) =>
    parsePlanFiles(readChangedSections(body) ?? body),
  );
  if (narrowed.length === all.length) return all;
  return (await readReportDeclared(taskId)) ? narrowed : all;
}
