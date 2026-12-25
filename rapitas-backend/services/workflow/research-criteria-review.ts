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
import { isConflictResolutionTask } from '../github/conflict-task-identity';
import { writeTaskCriteria, type CriteriaWriteDb } from '../task/task-criteria-write';
import { parseSpecArray } from '../intake/spec-quality-checker';
import {
  extractResearchCriteriaReview,
  reviewWording,
  type CriteriaReview,
} from './criteria-review';
import { settleScreenMockFromResearch } from './screen-mock/screen-mock-settle';
import { listOpenItems } from './mode-escalation';
import { ask, record, RESEARCH_CRITERIA_CAUSES } from './research-criteria-ask';
import { adoptChosenRewrite } from './research-criteria-adopt';
import { extractTaskFit, judgeTaskFit } from './task-fit/task-fit';
import { taskFitQuestions } from './task-fit/task-fit-question';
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
import {
  takeDeferredCritic,
  type CriticRejection,
  type DeferredCritic,
} from './criteria-critic-deferral';

export { CRITERIA_QUESTION_ID, reviewQuestion } from './research-criteria-question';

const log = createLogger('research-criteria-review');

export { RESEARCH_CRITERIA_CAUSES } from './research-criteria-ask';

type Row = {
  id: number;
  title: string;
  description?: string | null;
  workflowStatus: string | null;
  workflowMode?: string | null;
  goals?: string | null;
  constraints?: string | null;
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
 * @param onCriticRejected - Told when the critique held back for this report rejects it / 保留した批評の不合格通知
 * @returns True when the task was stopped for the person / 人の確認待ちにした場合 true
 */
export async function settleCriteriaFromResearch(
  taskId: number,
  researchMd: string,
  onCriticRejected?: (rejection: CriticRejection) => void,
): Promise<boolean> {
  const deferred = takeDeferredCritic(taskId, researchMd);
  try {
    if (await settleCriteria(taskId, researchMd, deferred)) return true;
    // NOTE: Every exit that asked nothing judges here, so a failed question or an
    // error cannot leave the report unjudged (task 2308).
    const rejection = await deferred?.run();
    if (rejection) {
      onCriticRejected?.(rejection);
      return false;
    }
    // #1913: a screen change is shown as mocks before the plan, after the other questions.
    return await settleScreenMockFromResearch(taskId, researchMd);
  } finally {
    deferred?.release();
  }
}

async function settleCriteria(
  taskId: number,
  researchMd: string,
  deferred: DeferredCritic | null,
): Promise<boolean> {
  try {
    const row = (await prisma.task.findUnique({
      where: { id: taskId },
      include: { theme: { select: { isDevelopment: true } } },
    })) as unknown as Row | null;
    if (!row?.theme?.isDevelopment || row.workflowStatus !== 'research_done') return false;
    const criteria = parseSpecArray(row.acceptanceCriteria);
    const review = criteria.length > 0 ? extractResearchCriteriaReview(researchMd, criteria) : null;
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
    // NOTE: Adopted before the critic so it reads the settled criteria; a rejected
    // report must not be split from (task 2308).
    if (system && revise) {
      await adopt(row, criteria, revise);
      if (await deferred?.run()) return false;
    }
    const criticPending: Record<string, unknown> = deferred ? { criticPending: true } : {};
    if (fit && auto && auto.decision.action !== 'legacy') {
      return await settleByPurpose(
        { taskId, fit, auto, revise: revise !== null, system },
        {
          adoptRewrite: () => Promise.resolve(), // adopted above, before the critic
          ask: (shown, stored, withRewrite) =>
            ask(
              row,
              criteria,
              withRewrite ? revise : null,
              shown,
              stored,
              listOpenItems(researchMd),
              criticPending,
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
      ...criticPending,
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
