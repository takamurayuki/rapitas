/**
 * task-fit-settle
 *
 * What the research-time entry does once a report names purposes (#1614):
 * split now, split after the answer, or keep the task whole with the reason,
 * and the `task_fit_judged` record with the four measures. The question file
 * and the criteria rewrite stay with research-criteria-review.ts, which passes
 * them in as hooks.
 */
import { CONFLICT_TASK_EXEMPT_REASON } from '../../../github/conflict-task-identity';
import { judgeTaskFit, type TaskFit } from '../task-fit';
import { taskFitQuestions, type TaskFitQuestions } from '../task-fit-question';
import {
  adoptTaskFitRecommendations,
  applyTaskFitSelections,
  recordTaskFit,
  TASK_FIT_CAUSES,
  type QuestionSelection,
  type StoredTaskFit,
} from '../task-fit-apply';
import { measureTaskFit } from './task-fit-measure';
import { noteSplitFailure, runTaskFitSplit, type TaskFitSplitResult } from './task-fit-split';
import type { AutoSplitJudgement } from './task-fit-split-judge';
import { toSplitParts } from './task-fit-split-parts';

/**
 * Record a task-fit judgement: every one, passed and unjudged too, so they can
 * be compared, with the stage and the four measures.
 *
 * @param taskId - Task id / タスクID
 * @param fit - The report, or null when unreadable / 申告（読めなければ null）
 * @param whenStopped - Result of a stopping older verdict / 旧判定で止めたときの結果
 * @param unresolvedDecisions - Design decisions left without a recommendation / 未解決の判断
 * @param auto - The purpose split judgement / 目的による分割の判定
 * @param autoResult - Its result / その結果
 */
export async function recordTaskFitJudgement(
  taskId: number,
  fit: TaskFit | null,
  whenStopped: 'stopped' | 'adopted',
  unresolvedDecisions: string[] = [],
  auto?: AutoSplitJudgement,
  autoResult?: string,
): Promise<void> {
  const verdict = fit ? judgeTaskFit(fit) : null;
  const decision = auto?.decision;
  const legacyResult = !verdict ? 'unjudged' : verdict.stop ? whenStopped : 'passed';
  const legacyProposal = verdict?.oversized ? fit?.split : null;
  const proposal = auto && auto.parts.length > 0 ? auto.parts : null;
  await recordTaskFit(taskId, TASK_FIT_CAUSES.judged, {
    stage: 'research',
    result: autoResult ?? legacyResult,
    reasons: decision ? decision.reasons : verdict ? verdict.reasons : ['no_readable_block'],
    plannedFileCount: fit?.plannedFiles.length ?? null,
    kinds: fit?.kinds ?? [],
    openDecisionCount: fit?.openDecisions.length ?? 0,
    splitProposal: decision ? proposal : legacyProposal,
    metrics: decision?.metrics ?? (fit ? measureTaskFit(fit) : null),
    ...(decision?.keepReason
      ? { keepReason: decision.keepReason, keepReasonText: decision.keepReasonText }
      : {}),
    ...(unresolvedDecisions.length > 0 ? { unresolvedDecisions } : {}),
  });
}

/**
 * Record a task left out of the size check (#1856), apart from passed and
 * unjudged ones so they can be counted.
 *
 * @param taskId - Task id / タスクID
 * @param fit - The report, or null when unreadable / 申告（読めなければ null）
 * @param unresolvedDecisions - Design decisions left without a recommendation / 未解決の判断
 */
export async function recordTaskFitExempt(
  taskId: number,
  fit: TaskFit | null,
  unresolvedDecisions: string[] = [],
): Promise<void> {
  await recordTaskFit(taskId, TASK_FIT_CAUSES.judged, {
    stage: 'research',
    result: 'exempt',
    reasons: [CONFLICT_TASK_EXEMPT_REASON],
    plannedFileCount: fit?.plannedFiles.length ?? null,
    kinds: fit?.kinds ?? [],
    openDecisionCount: fit?.openDecisions.length ?? 0,
    splitProposal: null,
    metrics: null,
    ...(unresolvedDecisions.length > 0 ? { unresolvedDecisions } : {}),
  });
}

function resultOf(auto: AutoSplitJudgement, done: TaskFitSplitResult | null): string {
  if (auto.decision.action === 'keep') return 'kept';
  if (auto.decision.action === 'pass') return 'passed';
  if (done?.skipped) return 'kept';
  return done?.ok ? 'split' : 'split_failed';
}

/** What settleByPurpose needs from the entry. */
export interface SettleHooks {
  /** Adopt the researcher's rewrite (a task the system filed). */
  adoptRewrite(): Promise<void>;
  /** Write the question and stop at awaiting_question. */
  ask(shown: TaskFitQuestions, stored: StoredTaskFit, withRewrite: boolean): Promise<void>;
}

/** The task as settleByPurpose sees it. */
export interface SettleInput {
  taskId: number;
  fit: TaskFit;
  auto: AutoSplitJudgement;
  /** The criteria review asks for a rewrite. */
  revise: boolean;
  /** The system filed the task: never asked. */
  system: boolean;
}

/**
 * Settle a report that names purposes. A rewrite or design question comes
 * first and the split waits for its answer (d6); otherwise the split is filed
 * now, and only a failed split stops the task.
 *
 * @param input - The task and its judgement / タスクと判定
 * @param hooks - Rewrite and question of the entry / 入口の書き直しと質問
 * @returns True when the task was stopped for the person / 人の確認待ちにした場合 true
 */
export async function settleByPurpose(input: SettleInput, hooks: SettleHooks): Promise<boolean> {
  const { taskId, fit, auto, revise, system } = input;
  const splits = auto.decision.action === 'split';
  const dropped = { droppedDependencies: auto.droppedDependencies };
  const design = fit.openDecisions.length > 0;
  if (system) {
    if (revise) await hooks.adoptRewrite();
    const unresolved = design ? await adoptTaskFitRecommendations(taskId, fit) : [];
    const done = splits ? await runTaskFitSplit(taskId, auto.parts, dropped) : null;
    if (done && !done.ok && !done.skipped) await noteSplitFailure(taskId, done);
    await recordTaskFitJudgement(taskId, fit, 'adopted', unresolved, auto, resultOf(auto, done));
    return false;
  }
  if (splits && !revise && !design) {
    const done = await runTaskFitSplit(taskId, auto.parts, dropped);
    await recordTaskFitJudgement(taskId, fit, 'stopped', [], auto, resultOf(auto, done));
    if (done.ok || done.skipped) return false;
    const shown = taskFitQuestions(fit, judgeTaskFit(fit), {
      mode: 'failed',
      parts: auto.parts,
      error: done.error,
    });
    await hooks.ask(
      shown,
      { split: auto.parts, openDecisions: [], mode: 'retry', ...dropped },
      false,
    );
    return true;
  }
  const result = splits ? 'deferred' : resultOf(auto, null);
  await recordTaskFitJudgement(taskId, fit, 'stopped', [], auto, result);
  if (!splits && !revise && !design) return false;
  const verdict = { oversized: false, stop: true, reasons: design ? ['open_decisions'] : [] };
  const shown = taskFitQuestions(
    fit,
    verdict,
    splits ? { mode: 'deferred', parts: auto.parts } : {},
  );
  const stored: StoredTaskFit = splits
    ? { split: auto.parts, openDecisions: fit.openDecisions, mode: 'deferred', ...dropped }
    : { split: [], openDecisions: fit.openDecisions };
  await hooks.ask(shown, stored, revise);
  return true;
}

/**
 * The answer to a question asked before a purpose split (d6): the rewrite,
 * then the design choices, then the split, so the follow-ups carry the
 * rewritten criteria. A failed split is noted and the task goes on whole —
 * the caller resumes at research_done right after, so it cannot stop here.
 *
 * @param taskId - Task being answered / 回答対象のタスク
 * @param stored - `taskFit` of the question's metadata / 質問の taskFit
 * @param selections - The person's choices / 選択結果
 * @param adoptChosenRewrite - Applies the chosen rewrite / 選んだ書き直しの適用
 * @returns True when the criteria changed / 完了条件を書き換えた場合 true
 */
export async function applyDeferredAnswer(
  taskId: number,
  stored: StoredTaskFit,
  selections: QuestionSelection[] | undefined,
  adoptChosenRewrite: () => Promise<boolean>,
): Promise<boolean> {
  const rewrote = await adoptChosenRewrite();
  await applyTaskFitSelections(
    taskId,
    { split: [], openDecisions: stored.openDecisions ?? [] },
    selections,
  );
  const parts = toSplitParts(Array.isArray(stored.split) ? stored.split : []);
  const done = await runTaskFitSplit(taskId, parts, {
    actor: 'user:task-fit',
    droppedDependencies: Array.isArray(stored.droppedDependencies)
      ? stored.droppedDependencies
      : [],
  });
  if (!done.ok && !done.skipped) await noteSplitFailure(taskId, done);
  return rewrote || done.ok;
}
