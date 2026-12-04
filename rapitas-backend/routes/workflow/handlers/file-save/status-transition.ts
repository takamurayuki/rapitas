/**
 * FileSave Status Transition
 *
 * Computes the auto workflow-status transition for a saved file (research /
 * plan / question / verify). The verify validator + self-repair bounce lives in
 * status-transition-verify-gate; persistence, transition recording and invariant
 * checks live in status-transition-apply. Not responsible for critic gates or
 * commit/PR completion.
 */

import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import type { WorkflowFileType } from '../../core/workflow-helpers';
import type { CompletionReviewReceipt } from '../../../../services/workflow/requirement-replan-commit';
import { parseQuestionOptionsBlock } from '../../../../services/workflow/question-options-parser';
import { roundWaitsOnOperator } from '../../../../services/workflow/question-operator-action';
import { enforcePlanQuestionBudget } from './plan-question-budget-gate';
import { runVerifySaveGate } from './status-transition-verify-gate';
import { applyStatusTransition } from './status-transition-apply';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Result of the status-transition stage. `newStatus` stays undefined when no
 * auto-transition applies (the caller then skips the downstream verify gates).
 */
export interface StatusTransitionOutcome {
  completionReceipt?: CompletionReviewReceipt;
  newStatus?: string;
  researchCompleted: boolean;
  verifyRerunAlreadyDone: boolean;
  verifyRepairBounced: boolean;
}

/**
 * Computes and persists the auto status transition for a saved workflow file.
 *
 * @param params - taskId / fileType / pre-save status / persisted content / 入力一式
 * @returns The transition outcome flags the downstream stages depend on
 */
export async function computeAndApplyStatusTransition(params: {
  taskId: number;
  fileType: WorkflowFileType;
  currentStatus: string | null | undefined;
  savedContent: string;
  /** A failing verify.md admitted at verify_done (task 1663). */
  lateFail?: boolean;
  /** Throws once the saving run was stopped (in-process callers). */
  assertOwnership?: () => void;
}): Promise<StatusTransitionOutcome> {
  const { taskId, fileType, savedContent } = params;
  let completionReceipt: CompletionReviewReceipt | undefined;
  let { currentStatus } = params;
  // Question saves may have waited behind a scheduler/answer decision. Never
  // use the caller's pre-lock snapshot to overwrite a terminal or held task.
  const questionSnapshot =
    fileType === 'question'
      ? await prisma.task.findUnique({
          where: { id: taskId },
          select: { status: true, workflowStatus: true, updatedAt: true },
        })
      : null;
  if (fileType === 'question') {
    if (!questionSnapshot || !['todo', 'in-progress'].includes(questionSnapshot.status)) {
      return {
        researchCompleted: false,
        verifyRerunAlreadyDone: false,
        verifyRepairBounced: false,
      };
    }
    currentStatus = questionSnapshot.workflowStatus;
    if (questionSnapshot.status === 'todo') {
      // stop-execution preserves workflowStatus and resets task.status to todo.
      // System bookkeeping must not hide the latest deliberate user stop.
      const lastUserTransition = await prisma.workflowTransition.findFirst({
        where: { taskId, OR: [{ actor: 'user' }, { cause: 'auto_run_stop_revert' }] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { cause: true },
      });
      if (
        lastUserTransition?.cause === 'manual_execution_stop_revert' ||
        lastUserTransition?.cause === 'manual_execution_stop_withdraw' ||
        lastUserTransition?.cause === 'auto_run_stop_revert'
      ) {
        return {
          researchCompleted: false,
          verifyRerunAlreadyDone: false,
          verifyRepairBounced: false,
        };
      }
    }
  }

  if (params.lateFail && fileType === 'verify') {
    const { runLateFailTransition } = await import('./late-fail/transition');
    const { newStatus: bouncedTo } = await runLateFailTransition(taskId, savedContent);
    // The bounce (or the hold) is already persisted: no generic status write.
    return {
      newStatus: bouncedTo,
      researchCompleted: false,
      verifyRerunAlreadyDone: false,
      verifyRepairBounced: true,
    };
  }

  // Auto-update workflowStatus
  let newStatus: string | undefined;

  log.info(`[Workflow] Processing fileType: ${fileType}, currentStatus: ${currentStatus}`);

  // Research concluded the requirement is ALREADY satisfied (explicit
  // "修正不要" verdict). Complete the task directly from research — no plan.md,
  // no implementation, no verify — so already-done work doesn't get a
  // duplicate PR. Only valid while still in the research phase.
  // NOTE: hypothesis/decision ledger seeding moved INTO writeWorkflowFile (the
  // universal save choke point) so the auto-run path — which writes via
  // writeWorkflowFile directly, bypassing this API route — also fires it.
  // writeWorkflowFile was already called above to persist savedContent.
  const researchCompleted = false;
  // True when a verify RE-RUN (ci_repair / verify_repair) reported a failure on
  // work that was ALREADY validated + PR'd — a false negative we complete instead
  // of looping. Marks the task done like researchCompleted does.
  let verifyRerunAlreadyDone = false;
  // True when attemptVerifyRepair() already bounced the workflow (and recorded
  // its OWN `verify_repair`-caused transition + task.update). Without this
  // flag the generic `if (newStatus)` block below unconditionally re-runs
  // BOTH the task.update and a SECOND `file_saved:verify` transition for the
  // same save — recorded milliseconds after the real `verify_repair` one.
  // That redundant transition becomes the newest row, so
  // verify-self-repair.hasFreshVerifyRejection() (which only looks at the
  // single most recent transition) no longer sees the bounce as fresh. The
  // CLI executor's completion epilogue then fails to skip, re-validates the
  // same verify.md on its own stale copy, hard-blocks the task, and a
  // downstream watchdog resets it all the way to `draft` — silently
  // discarding the research/plan/implementation work already done (observed
  // live on task 415: verify_repair bounce → redundant file_saved:verify →
  // epilogue hard-block → blocked_auto_retry → reset to draft).
  let verifyRepairBounced = false;
  // Parsed once and reused by the budget axis below and the kind resolution at
  // the end of this function — the same block answers both.
  const questionBlock = fileType === 'question' ? parseQuestionOptionsBlock(savedContent) : null;
  const questionWaitsOnOperator = roundWaitsOnOperator(questionBlock);
  // Research may establish that code changes are unnecessary, not that verification is complete.
  if (fileType === 'research' && (!currentStatus || currentStatus === 'draft')) {
    log.info(`[Workflow] Research completed: setting newStatus to research_done`);
    newStatus = 'research_done';
  } else if (fileType === 'plan' && (!currentStatus || currentStatus === 'research_done')) {
    newStatus = 'plan_created';
  } else if (
    fileType === 'question' &&
    currentStatus &&
    currentStatus !== 'awaiting_question' &&
    currentStatus !== 'completed'
  ) {
    // plan フェーズ発の質問（往復ループの主対象、task #897/#965）にのみライフタイム
    // 予算ガードを適用する。intake（research開始前）の質問は別 cause で raise
    // されるため対象外 — intake-policy.ts の ask/best-guess ポリシーの実効閾値を
    // 変えないため合算しない（研究フェーズの決定事項）。
    // 人の作業を待つ質問（運用者が依存を追加する・他タスクをマージする等）は
    // エージェントの質問予算とは別の軸で数える。同じ予算を共有していたため、
    // #1215 では「運用者作業が終わるまで保留にする」という正当な
    // エスカレーションが 3/3 で弾かれて blocked になった（B6）。
    if (currentStatus === 'plan_approved') {
      await enforcePlanQuestionBudget(
        taskId,
        questionWaitsOnOperator,
        questionBlock,
        undefined,
        savedContent,
      );
    }
    // 質問.md が保存されたらユーザー回答待ち状態に遷移する。
    // 復帰先 status は transition log の metadata.previousStatus に保存しておき、
    // 回答後に呼ばれる resume API（routes/workflow/handlers/workflow-handlers-resume.ts）が
    // この値を読み出して元状態に戻す。
    // NOTE: verify_done は以前ここで除外されていた（完了確認の質問という概念が
    // 無かったため、質問raise=常にdraftリセットで危険だった）。kindベースの
    // 振り分け導入(task 902)により、verify_done由来の質問はcompletion_confirmation
    // と判定されplan保持のままverify_doneへ復帰するため、除外を維持する理由がない。
    log.info(`[Workflow] Question saved: transitioning ${currentStatus} → awaiting_question`);
    newStatus = 'awaiting_question';
  } else if (fileType === 'verify') {
    const { assertOwnership } = params;
    const gate = await runVerifySaveGate({ taskId, currentStatus, savedContent, assertOwnership });
    if (gate.replanned) {
      return {
        newStatus: 'research_done',
        researchCompleted: false,
        verifyRerunAlreadyDone: false,
        verifyRepairBounced: true,
      };
    }
    ({ completionReceipt, newStatus, verifyRepairBounced } = gate);
  }

  if (newStatus && !verifyRepairBounced) {
    const applied = await applyStatusTransition({
      taskId,
      fileType,
      currentStatus,
      savedContent,
      newStatus,
      questionSnapshot,
      questionBlock,
      questionWaitsOnOperator,
      completionReceipt,
    });
    if (applied.aborted) {
      return {
        researchCompleted: false,
        verifyRerunAlreadyDone: false,
        verifyRepairBounced: false,
      };
    }
    completionReceipt = applied.completionReceipt;
  }

  return {
    newStatus,
    researchCompleted,
    verifyRerunAlreadyDone,
    verifyRepairBounced,
    ...(completionReceipt && newStatus === 'verify_done' ? { completionReceipt } : {}),
  };
}
