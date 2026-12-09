/**
 * plan-decision-question
 *
 * Turns a plan/decision conflict into a question with the counterexample, and
 * applies the person's answer to it. Judging is plan-decision-gate's job.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { recordTransition, type TransitionActor } from '../transition-recorder';
import { withTaskLifecycleLock } from '../task-lifecycle-lock';
import { PLAN_DECISION_OVERRIDE_CAUSE, type PlanDecisionEvaluation } from './plan-decision-gate';
import type { DecisionConflict } from './plan-decision-judge';
import { PLAN_DECISION_QUESTION_ID } from './plan-decision-causes';
import { readConflictedDecisionIds } from './plan-decision-keep-carry';
import { parkForDecisionQuestion, type ParkResult } from './plan-decision-park';

const log = createLogger('workflow:plan-decision-question');

type Blocking = Extract<PlanDecisionEvaluation, { status: 'conflict' | 'unjudged' }>;

const KIND_JA: Record<DecisionConflict['kind'], string> = {
  rejected: '却下案にしている',
  not_done: '作らないとしている',
  different_approach: '違う方式を採っている',
};

// Backslashes first: escaping them after the pipe would double the pipe's own escape.
const cell = (text: string) =>
  text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/**
 * question.md body for a blocked plan.
 *
 * @param evaluation - Conflict or unjudged evaluation. / 評価結果
 * @returns Markdown with the options block. / 質問本文
 */
export function renderDecisionQuestion(evaluation: Blocking): string {
  const detail =
    evaluation.status === 'conflict'
      ? [
          '計画がオペレーターの決定と食い違っているため、自動承認を止めました。',
          '',
          '| 決定の引用 | 計画の引用 | 理由 |',
          '| --- | --- | --- |',
          ...evaluation.conflicts.map(
            (c) =>
              `| ${cell(c.decisionQuote)} | ${cell(c.planQuote)} | ${KIND_JA[c.kind]}。${cell(c.reason)} |`,
          ),
        ]
      : [
          '計画がオペレーターの決定に従っているかを照合できませんでした（3回失敗）。確かめられないまま自動承認はしません。',
        ];
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: PLAN_DECISION_QUESTION_ID,
        summary: '計画をどうするか',
        options: [
          {
            key: 'keep',
            label: 'この計画を維持して承認する',
            consequence: '計画は変えずに承認へ進む',
            planImpact: 'none',
          },
          {
            key: 'revise',
            label: '決定どおりに計画を直す',
            consequence: '計画の作成に戻り、決定に従って直す',
            planImpact: 'approach',
          },
        ],
        freeTextRequired: false,
        freeTextReason: null,
        recommended: 'revise',
        recommendedReason: 'オペレーターの決定は、計画の担当が変更できない制約のためです。',
      },
    ],
  };
  return [
    '# 計画が決定と食い違っています',
    '',
    ...detail,
    '',
    '選択肢を使わず文章だけで回答した場合は、その文章を修正指示として計画を作り直します。',
    '',
    '```json:options',
    JSON.stringify(options, null, 2),
    '```',
  ].join('\n');
}

/** The pause could not be written; nothing of it was left behind. */
export class DecisionQuestionWriteError extends Error {
  constructor(taskId: number, cause: unknown) {
    super(`plan-decision question could not be saved for task ${taskId}`, { cause });
    this.name = 'DecisionQuestionWriteError';
  }
}

const MAX_PARK_ATTEMPTS = 3;

async function parkWithRetry(
  taskId: number,
  evaluation: Blocking,
  stopped: () => boolean,
): Promise<ParkResult> {
  const question = renderDecisionQuestion(evaluation);
  let failure: unknown;
  for (let attempt = 1; attempt <= MAX_PARK_ATTEMPTS; attempt++) {
    try {
      const result = await parkForDecisionQuestion(taskId, evaluation, question, stopped);
      if (result.outcome !== 'cas_missed') return result;
      failure = new Error('the task row changed before the update');
    } catch (err) {
      failure = err;
    }
    log.warn({ err: failure, taskId, attempt }, '[plan-decision] could not save the question');
  }
  throw new DecisionQuestionWriteError(taskId, failure);
}

/**
 * Save the question and park the task. Must NOT be called while holding the
 * task lifecycle lock (it is not re-entrant).
 *
 * @param taskId - Task whose plan is blocked. / 対象タスク
 * @param evaluation - Why it is blocked. / 評価結果
 * @param stopped - True once a stop revoked this attempt. / 停止されたか
 * @returns True when the task moved to awaiting_question; false when asking no
 *   longer applies. / 質問に回したら true
 * @throws {DecisionQuestionWriteError} Every attempt to write failed. / 保存に失敗し続けた
 */
export async function raiseDecisionQuestion(
  taskId: number,
  evaluation: Blocking,
  stopped: () => boolean = () => false,
): Promise<boolean> {
  const result = await withTaskLifecycleLock(taskId, () =>
    parkWithRetry(taskId, evaluation, stopped),
  );
  if (result.outcome !== 'parked') {
    log.info(
      { taskId, reason: result.outcome === 'not_applicable' ? result.reason : result.outcome },
      '[plan-decision] question not raised',
    );
    return false;
  }
  log.warn(
    { taskId, status: evaluation.status },
    '[plan-decision] plan not auto-approved — asked the operator',
  );
  try {
    const { notifyIntakeQuestionPending } =
      await import('../../communication/notification-service');
    await notifyIntakeQuestionPending({ taskId, taskTitle: result.title });
  } catch (err) {
    log.warn({ err, taskId }, '[plan-decision] question notification failed');
  }
  return true;
}

/** What an answer to the decision question means. */
export type DecisionAnswerOutcome = 'override' | 'revise_free_text' | 'none';

/**
 * Apply a resume answer to the decision question. Only a person's `keep`
 * records an override; free text is never read as approval.
 *
 * @param input - Answer, actor, who answered and the pause metadata. / 回答と回答元と質問の遷移情報
 * @returns `override` after recording it, `revise_free_text` when the caller
 *   must send the text back to the planner, otherwise `none`. / 回答の扱い
 */
export async function applyPlanDecisionAnswer(input: {
  taskId: number;
  actor: TransitionActor;
  answer?: string;
  selections?: { questionId: string; selectedKey: string | null }[];
  questionMeta: Record<string, unknown> | null | undefined;
  timeoutDb?: Pick<typeof prisma, 'workflowTransition'>;
  /** Kept with the override: the growth gate allows only some sources. */
  sourceLabel?: string;
}): Promise<DecisionAnswerOutcome> {
  const { taskId, actor, answer, selections, questionMeta, timeoutDb, sourceLabel } = input;
  if (actor !== 'user' && !(actor === 'system' && timeoutDb)) return 'none';
  const picked = selections?.find((s) => s.questionId === PLAN_DECISION_QUESTION_ID);
  if (picked?.selectedKey !== 'keep') return answer?.trim() ? 'revise_free_text' : 'none';

  const { planHash, decisionsHash } = questionMeta ?? {};
  if (typeof planHash !== 'string' || typeof decisionsHash !== 'string') return 'none';
  // Which decisions this keep answers, so a re-saved plan is not asked again (task 1894).
  const conflictDecisionIds = await readConflictedDecisionIds(
    timeoutDb ?? prisma,
    taskId,
    planHash,
    decisionsHash,
  ).catch(() => []);
  const transition = {
    taskId,
    fromStatus: 'awaiting_question',
    // NOTE: Not 'awaiting_question' — readers take the newest row into that status as the pause.
    toStatus: 'plan_created',
    actor,
    cause: PLAN_DECISION_OVERRIDE_CAUSE,
    phase: 'plan',
    metadata: {
      planHash,
      decisionsHash,
      ...(conflictDecisionIds.length > 0 ? { conflictDecisionIds } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
    },
  };
  if (timeoutDb) {
    await timeoutDb.workflowTransition.create({
      data: { ...transition, metadata: JSON.stringify(transition.metadata) },
    });
  } else {
    await recordTransition(transition);
  }
  return 'override';
}
