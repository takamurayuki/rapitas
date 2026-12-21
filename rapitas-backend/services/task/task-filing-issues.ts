/**
 * task-filing-issues
 *
 * The writing mistakes of a newly filed task, returned in the POST /tasks
 * response so the filer can fix them before an agent spends tokens on them
 * (task 2183). Four kinds only: empty goals, empty constraints, a criterion
 * naming only an earlier phase's artifact, and the rules of
 * `criteria-rules.ts`. Advice: it never refuses a task. Pure; not responsible
 * for who is told (the route) or for rewriting a criterion (`criteria-autofix.ts`).
 */
import {
  findCriterionIssues,
  findSpecIssues,
  type CriterionIssue,
} from '../assistant/criteria-rules';
import { parseSpecArray } from '../intake/spec-quality-checker';
import { PRIOR_ARTIFACT_MESSAGE, priorArtifactSuggestion } from '../intake/prior-artifact-rule';

/** One finding, in the shape of a {@link CriterionIssue}. */
export interface FilingIssue {
  code: 'missing_goals' | 'missing_constraints' | 'prior_artifact' | CriterionIssue['code'];
  /** What is wrong, in one sentence. / 何が問題か */
  message: string;
  /** How to fix it. / 直し方 */
  suggestion: string;
}

/** The stored task columns this reads. */
export interface FilingIssuesInput {
  id: number;
  title: string;
  description?: string | null;
  deliverable?: string | null;
  goals: unknown;
  constraints: unknown;
  acceptanceCriteria: unknown;
}

/**
 * Inspect a created task's spec.
 *
 * @param task - The created task / 作成されたタスク
 * @returns The findings, empty when none apply / 該当した点検結果
 */
export function buildFilingIssues(task: FilingIssuesInput): FilingIssue[] {
  const issues: FilingIssue[] = [];
  if (parseSpecArray(task.goals).length === 0) {
    issues.push({
      code: 'missing_goals',
      message: 'ゴールが空だと、着手の前の確認で止まる',
      suggestion: `PATCH /tasks/${task.id} の goals に、終わったときに何がどうなっているかを登録してください。`,
    });
  }
  if (parseSpecArray(task.constraints).length === 0) {
    issues.push({
      code: 'missing_constraints',
      message: '制約が空だと、着手の前の確認で止まる',
      suggestion: `PATCH /tasks/${task.id} の constraints に、守るべきことを登録してください。`,
    });
  }
  const criteria = parseSpecArray(task.acceptanceCriteria);
  for (const text of criteria) {
    const suggestion = priorArtifactSuggestion(text);
    if (suggestion) {
      issues.push({ code: 'prior_artifact', message: PRIOR_ARTIFACT_MESSAGE, suggestion });
    }
    issues.push(...findCriterionIssues(text, 'jury'));
  }
  // Only a task with criteria: the spec rule asks for an ending beside them.
  if (criteria.length > 0) {
    issues.push(
      ...findSpecIssues({
        title: task.title,
        description: task.description ?? null,
        acceptanceCriteria: criteria,
        deliverable: task.deliverable,
      }),
    );
  }
  return issues;
}
