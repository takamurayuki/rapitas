/**
 * operator-decisions
 *
 * Collects what the operator already decided for a task (the description's
 * decision section, intake answers, question answers, revision instructions)
 * and renders it as a planner constraint. Judging a plan against these lives in
 * plan-decision-judge / plan-decision-gate.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import {
  ANSWER_CAUSE,
  CARVE_OUT_CAUSE,
  REVISION_CAUSE,
  orderDecisions,
  type UnnumberedDecision,
} from './decision-timeline';
import { hashText, listDescriptionSections } from './description-sections';
import { TASK_DESCRIPTION_UPDATED_CAUSE } from './plan-decision-causes';
import {
  DESIGN_QUESTION_CAUSE,
  dropExcludedDecisionLines,
  filterExcludedAnswers,
  readExcludedSummaries,
} from './split-exclusion';

export { extractDecisionSections, extractIntakeAnswers, hashText } from './description-sections';
export type { OperatorDecisionSource } from './decision-timeline';

const log = createLogger('workflow:operator-decisions');

/** One thing the operator decided, numbered oldest first. */
export interface OperatorDecision extends UnnumberedDecision {
  id: string;
}

/**
 * Every operator decision on record for a task, oldest first so a later one can
 * be read as overriding an earlier one.
 *
 * @param taskId - Task being planned. / 対象タスク
 * @returns Numbered decisions; empty when the operator decided nothing. / 決定一覧
 * @throws Whatever the database read throws — a caller deciding approval must
 *   not read a failed lookup as "no decisions". / DB読み取り失敗
 */
export async function collectOperatorDecisions(
  taskId: number,
  db: Pick<typeof prisma, 'task' | 'workflowTransition'> = prisma,
): Promise<OperatorDecision[]> {
  const [task, rows] = await Promise.all([
    db.task.findUnique({ where: { id: taskId }, select: { description: true, createdAt: true } }),
    db.workflowTransition.findMany({
      where: {
        taskId,
        cause: {
          in: [
            ANSWER_CAUSE,
            REVISION_CAUSE,
            CARVE_OUT_CAUSE,
            TASK_DESCRIPTION_UPDATED_CAUSE,
            // Maps a design answer's id to the decision it was about.
            DESIGN_QUESTION_CAUSE,
          ],
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, createdAt: true, cause: true, metadata: true },
    }),
  ]);
  const description = task?.description ?? '';
  // Decisions a split did not carry into this task are not its constraints (#1661).
  const excluded = readExcludedSummaries(description);
  const sections = listDescriptionSections(dropExcludedDecisionLines(description));
  const answers = filterExcludedAnswers(rows, excluded);
  return orderDecisions(sections, answers, task?.createdAt).map((decision, index) => ({
    id: `D${index + 1}`,
    ...decision,
  }));
}

/**
 * Hash of a decision set.
 *
 * @param decisions - Collected decisions. / 決定一覧
 * @returns sha256 hex. / ハッシュ
 */
export function hashDecisions(decisions: OperatorDecision[]): string {
  return hashText(JSON.stringify(decisions.map((d) => [d.source, d.text])));
}

const SECTION_TEXT = {
  ja: [
    '# 却下できない制約（オペレーターの決定）',
    '',
    '以下はオペレーターが決めたことです。後の番号が先の番号を上書きします。計画はこれに従ってください。',
    '- 却下案や非対象に書かない。',
    '- 別の方式に置き換えない。',
    '- 実行できない場合は、計画を保存せず、反例（実行できない根拠）を添えて question.md を保存する。',
    '',
    '決定と食い違う計画は自動承認されず、質問に回ります。',
  ],
  en: [
    '# Non-negotiable constraints (operator decisions)',
    '',
    'The operator decided the following. A later number overrides an earlier one. The plan must follow them.',
    '- Do not list them as rejected alternatives or non-goals.',
    '- Do not replace them with a different approach.',
    '- If one cannot be carried out, save question.md with the counterexample instead of a plan.',
    '',
    'A plan that contradicts a decision is not auto-approved; it becomes a question.',
  ],
} as const;

/**
 * Planner prompt section listing every decision. Returns '' on a read failure —
 * enforcement is the approval-side check, this is only the instruction.
 *
 * @param taskId - Task being planned. / 対象タスク
 * @param language - Output language. / 出力言語
 * @returns Markdown section, or ''. / 節、無ければ空文字
 */
export async function buildOperatorDecisionSection(
  taskId: number,
  language: 'ja' | 'en',
): Promise<string> {
  try {
    const decisions = await collectOperatorDecisions(taskId);
    if (decisions.length === 0) return '';
    const body = decisions.map((d) => `## ${d.id} (${d.source})\n${d.text}`);
    return [...SECTION_TEXT[language], '', ...body].join('\n');
  } catch (err) {
    log.warn({ err, taskId }, '[operator-decisions] could not build the planner section');
    return '';
  }
}
