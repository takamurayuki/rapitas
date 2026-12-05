/**
 * plan-question-budget-gate
 *
 * One step of the question.md save path: decide what happens to a new
 * plan-phase question round once its budget axis is exhausted — adopt the
 * recommended option when that is safe, leave it to a person when the option
 * is heavy, otherwise block the task and refuse the save. Extracted from status-transition.ts, which is already past the
 * 300-line soft limit — this owns only that decision, not the status
 * transition it guards.
 */
import { createLogger } from '../../../../config/logger';
import { ConflictError } from '../../../../middleware/error-handler';
import {
  checkPlanQuestionBudget,
  blockPlanQuestionOverBudget,
} from '../../../../services/workflow/workflow-plan-question-guard';
import {
  buildHumanHoldNote,
  findHeavyRecommendations,
  readHumanHoldQuestionIds,
} from '../../../../services/workflow/plan-question-heavy-option';
import {
  isQuestionBlockEligibleForAutoAnswer,
  parseQuestionOptionsBlock,
  type ParsedQuestionBlock,
} from '../../../../services/workflow/question-options-parser';
import { roundWaitsOnOperator } from '../../../../services/workflow/question-operator-action';
import { recordTransition } from '../../../../services/workflow/transition-recorder';

const log = createLogger('workflow:plan-question-budget-gate');

/** Cause recorded when an exhausted agent budget adopts the recommendation. */
export const PLAN_QUESTION_AUTO_ADOPT_CAUSE = 'plan_question_budget_auto_adopt';

/** Cause recorded when an exhausted agent budget leaves a heavy option to a person. */
const PLAN_QUESTION_HUMAN_HOLD_CAUSE = 'plan_question_budget_human_hold';

/** How long to let the question.md save commit before answering it. */
const AUTO_ADOPT_DELAY_MS = 3_000;

/**
 * Rounds past the cap that may still auto-adopt; beyond them the task blocks.
 *
 * NOTE: Unbounded adoption looped TempoRaid task 1403 (2026-11-23): its
 * planner kept producing a broken plan (a Codex output bug dropped lines), the
 * implementer asked the same question each round, "revise the plan" was
 * adopted, and the planner failed again — five adopted rounds in under an
 * hour, with auto-run paused, since answer-driven phases dispatch directly.
 */
const MAX_AUTO_ADOPTED_ROUNDS = 2;

/** What happened to the round. */
export type PlanQuestionBudgetOutcome = 'allowed' | 'auto_adopt' | 'human_hold';

/** Injectable side effects (tests). */
export interface PlanQuestionBudgetDeps {
  /** Answer the just-saved question with its recommended options, later. */
  scheduleAutoAdopt: (taskId: number) => void;
}

/**
 * Answer the saved question with its recommended options through the same
 * path as a human answer, once the save has committed.
 *
 * @param taskId - Task whose question.md was just saved / 対象タスク
 */
function scheduleAutoAdoptAfterSave(taskId: number): void {
  const timer = setTimeout(() => {
    void import('./plan-question-auto-adopt')
      .then((m) => m.adoptRecommendedAnswer(taskId))
      .catch((err) => log.warn({ err, taskId }, '[plan-question] auto-adopt failed'));
  }, AUTO_ADOPT_DELAY_MS);
  // Never the reason a process (or a test run) stays alive.
  timer.unref?.();
}

const defaultDeps: PlanQuestionBudgetDeps = { scheduleAutoAdopt: scheduleAutoAdoptAfterSave };

/**
 * Add the human-hold marker to a question about to be saved, when its budget
 * is spent and a recommended option is heavy (schema, protected path, new
 * dependency). Runs BEFORE persistence so body and marker are one write.
 *
 * @param taskId - Task raising the question. / 質問を上げたタスク
 * @param content - question.md body about to be saved. / 保存前の本文
 * @param currentStatus - Workflow status before the save. / 保存前の状態
 * @returns The body, with the hold note appended when it applies. / 必要なら印を付けた本文
 */
export async function annotateHeavyQuestionForHuman(
  taskId: number,
  content: string,
  currentStatus: string,
): Promise<string> {
  if (currentStatus !== 'plan_approved' && currentStatus !== 'awaiting_question') return content;
  const block = parseQuestionOptionsBlock(content);
  const heavy = block ? findHeavyRecommendations(block) : [];
  if (heavy.length === 0) return content;
  // A re-save while awaiting is not a new round: the held round is already
  // counted, so only a count PAST the limit means the budget had been spent.
  const spent =
    currentStatus === 'plan_approved'
      ? !(await checkPlanQuestionBudget(taskId, roundWaitsOnOperator(block))).allowed
      : await checkPlanQuestionBudget(taskId).then((b) => b.unreadable || b.count > b.limit);
  return spent ? `${content}${buildHumanHoldNote(heavy)}` : content;
}

/**
 * Enforce the plan-phase question budget for one incoming round.
 *
 * `waitsOnOperator` decides WHICH budget the round is charged to. The two axes
 * are separate because an agent asking again and a task waiting for a human to
 * act have different owners: the agent can stop asking, but it cannot make the
 * human act, so sharing one budget makes the task fail whenever the human is
 * slower than the cap. Measured on #1215 — three rounds shared the budget and
 * the fourth, "hold until the operator finishes", was refused at 3/3 and the
 * task went blocked.
 *
 * NOTE: Once the AGENT axis is spent, a round whose every recommendation is
 * safe to adopt (no gate change, no operator work — the same test the
 * no-answer timeout uses) is answered with those recommendations instead of
 * blocking. Blocking sent TempoRaid task 1347 (2026-11-23) to the blocked
 * auto-retry, which reset it to draft and reused the same plan, so the
 * implementer stopped on the same question again — a loop only a human could
 * break. The operator axis never auto-adopts: no answer can do a human's work.
 *
 * NOTE: A recommendation that widens the task (schema, protected path, new
 * dependency) is never adopted — task 1537 adopted a schema change unchecked.
 * It stays awaiting_question, and the marker in the saved body keeps the inbox
 * and the no-reply timeout from answering it.
 *
 * @param taskId - Task raising the question. / 質問を上げたタスク
 * @param waitsOnOperator - Whether this round waits on human work. / 人の作業待ちか
 * @param block - The round's parsed `json:options`, if any. / 質問の選択肢ブロック
 * @param deps - Injectable scheduler (tests). / 依存の注入
 * @param savedContent - The persisted question.md body. / 保存済みの本文
 * @returns 'allowed' within budget, 'auto_adopt' when the recommendation will be applied,
 *   'human_hold' when a person must answer. / 判定
 * @throws {ConflictError} When the charged axis is exhausted and nothing can be adopted,
 *   or a heavy round was saved without its marker. / 該当軸が尽き自動採用もできない場合、重い案に印が無い場合
 */
export async function enforcePlanQuestionBudget(
  taskId: number,
  waitsOnOperator: boolean,
  block: ParsedQuestionBlock | null = null,
  deps: PlanQuestionBudgetDeps = defaultDeps,
  savedContent = '',
): Promise<PlanQuestionBudgetOutcome> {
  const budget = await checkPlanQuestionBudget(taskId, waitsOnOperator);
  if (budget.allowed) return 'allowed';

  const axis = budget.exhausted ?? 'agent';
  const used = axis === 'operator' ? budget.operatorCount : budget.count;
  const cap = axis === 'operator' ? budget.operatorLimit : budget.limit;

  // `used` counts the prior rounds, so rounds cap+1 … cap+MAX are adopted.
  const withinAutoAdopt = used < cap + MAX_AUTO_ADOPTED_ROUNDS;
  if (
    axis === 'agent' &&
    withinAutoAdopt &&
    block &&
    isQuestionBlockEligibleForAutoAnswer(block).eligible
  ) {
    const heavy = findHeavyRecommendations(block);
    if (heavy.length > 0) {
      const marked = readHumanHoldQuestionIds(savedContent);
      // An unmarked heavy question would be answered by the no-reply timeout.
      if (!heavy.every((h) => marked.has(h.questionId))) {
        throw new ConflictError(
          'the recommended option needs a person but question.md was saved without the hold marker; save the question again',
          'PLAN_QUESTION_HOLD_UNMARKED',
        );
      }
      await recordTransition({
        taskId,
        fromStatus: 'plan_approved',
        toStatus: 'plan_approved',
        actor: 'system',
        cause: PLAN_QUESTION_HUMAN_HOLD_CAUSE,
        phase: 'plan',
        metadata: { count: used, limit: cap, heavy },
      }).catch(() => {});
      log.info(
        { taskId, count: used, limit: cap, heavy },
        '[plan-question] the recommended option is heavy — leaving the question to a person',
      );
      return 'human_hold';
    }
    await recordTransition({
      taskId,
      fromStatus: 'plan_approved',
      toStatus: 'plan_approved',
      actor: 'system',
      cause: PLAN_QUESTION_AUTO_ADOPT_CAUSE,
      phase: 'plan',
      metadata: {
        count: used,
        limit: cap,
        recommended: block.questions.map((q) => ({ questionId: q.id, key: q.recommended })),
      },
    }).catch(() => {});
    log.info(
      { taskId, count: used, limit: cap },
      '[plan-question] agent question budget spent — adopting the recommended option instead of blocking',
    );
    deps.scheduleAutoAdopt(taskId);
    return 'auto_adopt';
  }

  await blockPlanQuestionOverBudget(taskId, used, cap, axis, savedContent);
  throw new ConflictError(
    `plan-phase question rounds reached the ${axis} lifetime cap (${used}/${cap}); task blocked instead of raising another question`,
    axis === 'operator' ? 'OPERATOR_ACTION_WAIT_EXHAUSTED' : 'PLAN_QUESTION_BUDGET_EXHAUSTED',
  );
}
