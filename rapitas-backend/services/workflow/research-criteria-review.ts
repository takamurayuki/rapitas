/**
 * research-criteria-review
 *
 * Acts on the completion-criteria review the researcher wrote into
 * research.md (#1561). The plan is made against the criteria, so they must be
 * settled before it: a "revise" on a person's task stops the workflow at
 * awaiting_question with the findings and the proposed rewrite, and the
 * answer resumes at research_done — the research stands, only the criteria
 * changed, so it is not run again. A task the system filed adopts the
 * proposal and goes on (approved 2026-11-16).
 *
 * The same stop also asks how to split a task that is too large and the
 * design choices its description leaves open (#1573, task-fit/), because the
 * research is not run again and a later stop would never be reached. A task
 * whose report names two or more independent purposes is split by purpose
 * without a question (#1614, task-fit/auto-split/); after a rewrite or design
 * question the split waits for the answer, so it carries the rewritten criteria.
 * A PR conflict-resolution task gets no size check or split (#1856): the files
 * it merges are not its size, and it leaves no diff that could be divided.
 *
 * Every review is recorded as `criteria_reviewed` with its finding kinds,
 * the evidence for moving a kind into the rule layer (criteria-autofix.ts).
 * Runs only on a task just settled at research_done, so a resumed task is
 * not asked again and the HTTP save and the CLI epilogue cannot both ask.
 * Fails open: a missing block or a refused write lets the task go on. The
 * screen-mock stop (#1913) is the exception: it fails closed.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { writeWorkflowFile } from './workflow-file-utils';
import { isConflictResolutionTask } from '../github/conflict-task-identity';
import { recordTransition } from './transition-recorder';
import { notifyIntakeQuestionPending } from '../communication/notification-service';
import { writeTaskCriteria, type CriteriaWriteDb } from '../task/task-criteria-write';
import { parseSpecArray } from '../intake/spec-quality-checker';
import {
  CRITERIA_REVIEWED_CAUSE,
  extractResearchCriteriaReview,
  reviewWording,
  type CriteriaReview,
} from './criteria-review';
import { settleScreenMockFromResearch } from './screen-mock/screen-mock-settle';
import { listOpenItems } from './mode-escalation';
import { reviewQuestion, taskFitOnlyQuestion } from './research-criteria-question';
import { adoptChosenRewrite } from './research-criteria-adopt';
import { extractTaskFit, judgeTaskFit } from './task-fit/task-fit';
import { taskFitQuestions, type TaskFitQuestions } from './task-fit/task-fit-question';
import {
  adoptTaskFitRecommendations,
  applyTaskFitSelections,
  type StoredTaskFit,
} from './task-fit/task-fit-apply';
import { judgeAutoSplit } from './task-fit/auto-split/task-fit-split-judge';
import {
  applyDeferredAnswer,
  recordTaskFitExempt,
  recordTaskFitJudgement as recordJudgement,
  settleByPurpose,
} from './task-fit/auto-split/task-fit-settle';

export { CRITERIA_QUESTION_ID, reviewQuestion } from './research-criteria-question';

const log = createLogger('research-criteria-review');

/** Transition causes this records. */
export const RESEARCH_CRITERIA_CAUSES = {
  reviewed: CRITERIA_REVIEWED_CAUSE,
  adopted: 'criteria_review_adopted',
  question: 'criteria_review_question',
} as const;

type Row = {
  id: number;
  title: string;
  description?: string | null;
  workflowStatus: string | null;
  workflowMode?: string | null;
  acceptanceCriteria: unknown;
  autoCreatedFromBacklog?: boolean | null;
  agentGenerated?: boolean | null;
  githubPrId?: number | null;
  theme: { isDevelopment: boolean } | null;
};

const db = prisma as unknown as CriteriaWriteDb;

/**
 * Settle the criteria and the task-fit judgement before the plan is made.
 *
 * @param taskId - Task whose research.md was just saved / research.md を保存したタスク
 * @param researchMd - The saved research.md / 保存した調査結果
 * @returns True when the task was stopped for the person / 人の確認待ちにした場合 true
 */
export async function settleCriteriaFromResearch(
  taskId: number,
  researchMd: string,
): Promise<boolean> {
  if (await settleCriteria(taskId, researchMd)) return true;
  // #1913: a screen change is shown as mocks before the plan, after the other questions.
  return settleScreenMockFromResearch(taskId, researchMd);
}

async function settleCriteria(taskId: number, researchMd: string): Promise<boolean> {
  try {
    const row = (await prisma.task.findUnique({
      where: { id: taskId },
      include: { theme: { select: { isDevelopment: true } } },
    })) as unknown as Row | null;
    if (!row?.theme?.isDevelopment || row.workflowStatus !== 'research_done') return false;
    const criteria = parseSpecArray(row.acceptanceCriteria);
    const review =
      criteria.length > 0 ? extractResearchCriteriaReview(researchMd, criteria.length) : null;
    if (review) {
      await record(taskId, RESEARCH_CRITERIA_CAUSES.reviewed, {
        verdict: review.verdict,
        findings: review.findings.map((f) => ({ index: f.index, kind: f.kind })),
        // #1891: read back by a split to put its parts in the settled wording.
        ...reviewWording(criteria, review),
      });
    } else if (criteria.length > 0) {
      log.info({ taskId }, '[research-criteria] research.md carries no criteria review');
    }
    const revise = review?.verdict === 'revise' ? review : null;
    const system = row.autoCreatedFromBacklog === true || row.agentGenerated === true;
    const fit = extractTaskFit(researchMd);
    const exempt = isConflictResolutionTask(row);
    const auto = fit && !exempt ? await judgeAutoSplit(taskId, row.description, fit) : null;
    if (fit && auto && auto.decision.action !== 'legacy') {
      return await settleByPurpose(
        { taskId, fit, auto, revise: revise !== null, system },
        {
          adoptRewrite: () => (revise ? adopt(row, criteria, revise) : Promise.resolve()),
          ask: (shown, stored, withRewrite) =>
            ask(
              row,
              criteria,
              withRewrite ? revise : null,
              shown,
              stored,
              listOpenItems(researchMd),
            ),
        },
      );
    }
    // NOTE: #1632 — when the effective settings run no planner, a report
    // without purposes is judged by its declared files here: no plan stage
    // will ever judge it. The older size question then gives way to that check.
    const fileFitMod = await import('./task-fit/file-split/research-file-fit');
    const fileFit = exempt
      ? null
      : await fileFitMod.resolveResearchFileFit({
          researchMd,
          fit,
          workflowMode: row.workflowMode,
        });
    const byFiles = async () => {
      if (!fileFit) return false;
      const { settleResearchByFiles } = await import('./task-fit/file-split/file-split-settle');
      return settleResearchByFiles(taskId, fileFit);
    };
    const stoppedFit = fit && judgeTaskFit(fit).stop ? fit : null;
    const note = (when: 'stopped' | 'adopted', unresolved: string[] = []) =>
      exempt
        ? recordTaskFitExempt(taskId, fit, unresolved)
        : recordJudgement(taskId, fit, when, unresolved);
    if (system) {
      if (revise) await adopt(row, criteria, revise);
      const unresolved = stoppedFit ? await adoptTaskFitRecommendations(taskId, stoppedFit) : [];
      await note('adopted', unresolved);
      return await byFiles();
    }
    await note('stopped');
    const fitAsk =
      fileFit || exempt
        ? fileFitMod.designOnlyQuestions(stoppedFit)
        : stoppedFit && {
            shown: taskFitQuestions(stoppedFit, judgeTaskFit(stoppedFit)),
            stored: { split: stoppedFit.split, openDecisions: stoppedFit.openDecisions },
          };
    if (!revise && !fitAsk) return await byFiles();
    const shown = fitAsk?.shown ?? { sections: [], questions: [] };
    await ask(row, criteria, revise, shown, fitAsk?.stored ?? null, listOpenItems(researchMd), {
      // Judged after the answer, against the criteria it settles.
      ...(fileFit ? { fileFitPending: fileFit } : {}),
    });
    return true;
  } catch (err) {
    log.warn({ err, taskId }, '[research-criteria] could not settle the criteria — going on');
    return false;
  }
}

async function adopt(row: Row, before: string[], review: CriteriaReview) {
  const written = await writeTaskCriteria(db, {
    taskId: row.id,
    next: { acceptanceCriteria: review.proposed },
    actor: 'system:research-criteria-review',
  });
  if (!written.ok) {
    log.warn({ taskId: row.id, reason: written.reason }, '[research-criteria] proposal refused');
    return;
  }
  await record(row.id, RESEARCH_CRITERIA_CAUSES.adopted, {
    before,
    after: review.proposed,
    findings: review.findings,
  });
}

async function ask(
  row: Row,
  criteria: string[],
  review: CriteriaReview | null,
  fitQuestions: TaskFitQuestions,
  storedFit: StoredTaskFit | null,
  openItems: string[],
  extra: Record<string, unknown> = {},
) {
  await writeWorkflowFile(
    row.id,
    'question',
    review
      ? reviewQuestion(row.title, criteria, review, openItems, fitQuestions)
      : taskFitOnlyQuestion(row.title, fitQuestions),
  );
  await prisma.task.update({
    where: { id: row.id },
    data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
  });
  // NOTE: resume, not spec_change. A spec_change answer archives and resets
  // to draft, which would run the research again; here the research stands
  // and the answer returns to research_done, before the plan.
  await record(
    row.id,
    RESEARCH_CRITERIA_CAUSES.question,
    {
      previousStatus: 'research_done',
      kind: 'execution_continuation',
      findings: review?.findings ?? [],
      // Kept for applyCriteriaReviewSelection: the button applies this rewrite.
      proposedCriteria: review?.proposed ?? [],
      ...(storedFit ? { taskFit: storedFit } : {}),
      ...extra,
    },
    'awaiting_question',
  );
  await notifyIntakeQuestionPending({ taskId: row.id, taskTitle: row.title }).catch(() => {});
}

/**
 * Apply the person's answer to a criteria question: the task-fit choices, then
 * the rewrite when they chose it. A split that was applied wins over the
 * rewrite. A question asked before a purpose split (`mode: 'deferred'`,
 * #1614) applies the rewrite first, then the design choices, then the split.
 *
 * Collected input must reach the result (lesson 2026-11): picking 「推奨の完了
 * 条件に書き換える」 has to change the criteria the plan is made against, not
 * just be recorded as an answer.
 *
 * @param taskId - Task being answered / 回答対象のタスク
 * @param questionMeta - Metadata of the criteria_review_question transition / 質問の遷移メタデータ
 * @param selections - The person's choices / 選択結果
 * @param answerMeta - Extra metadata of the answer; omitted means a person answered / 回答の追加メタデータ
 * @returns True when the criteria were rewritten / 書き換えた場合 true
 */
export async function applyCriteriaReviewSelection(
  taskId: number,
  questionMeta: Record<string, unknown> | null | undefined,
  selections: { questionId: string; selectedKey: string | null }[] | undefined,
  answerMeta?: Record<string, unknown>,
): Promise<boolean> {
  const stored = questionMeta?.taskFit as StoredTaskFit | undefined;
  const rewrite = () =>
    adoptChosenRewrite(taskId, questionMeta, selections, answerMeta, (id, metadata) =>
      record(id, RESEARCH_CRITERIA_CAUSES.adopted, metadata),
    );
  if (stored?.mode === 'deferred') return applyDeferredAnswer(taskId, stored, selections, rewrite);
  if (await applyTaskFitSelections(taskId, stored, selections)) return true;
  return rewrite();
}

// NOTE: recordJudgement moved to task-fit-settle.ts (#1614), adoptChosenRewrite to research-criteria-adopt.ts (1746).

async function record(
  taskId: number,
  cause: string,
  metadata: Record<string, unknown>,
  toStatus = 'research_done',
) {
  await recordTransition({
    taskId,
    fromStatus: 'research_done',
    toStatus,
    actor: 'system',
    cause,
    phase: 'research',
    metadata,
  }).catch((err) => log.warn({ err, taskId, cause }, '[research-criteria] could not record'));
}
