/**
 * Workflow Handlers / Declaration Addition Apply
 *
 * Applies a person's "add these files to the plan" decision to a task waiting on
 * an implementation question: checks the state, saves the rewritten declaration
 * and resumes the implementer without a planner run. Validating the request
 * itself belongs to plan-declaration-files.routes.ts.
 */
import { prisma, createLogger } from '../../../../config';
import { ConflictError, NotFoundError } from '../../../../middleware/error-handler';
import { releaseHaltOnHumanAnswer } from '../../../../services/workflow/halt-release';
import { addFilesToDeclaration } from '../../../../services/workflow/plan-declaration-add/declaration-addition';
import {
  readQuestionMetadata,
  resolveExplicitOrDefaultKind,
} from '../../../../services/workflow/question-kind-resolver';
import { resolveTaskWorkflowState } from '../../../../services/task/task-resolver';
import { withTaskLifecycleLock } from '../../../../services/workflow/task-lifecycle-lock';
import { writeWorkflowFile } from '../../../../services/workflow/workflow-file-utils';
import { WorkflowFileVersionConflictError } from '../../../../services/workflow/workflow-files/write-errors';
import { RESTORE_QUESTION_PAUSE_CAUSE } from '../../../../services/workflow/workflow-reconciler-question-pause';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';
import { applyResumeFromQuestionAnswerLocked } from '../workflow-handlers-resume-continuation';
import { reconcileDecisionsAfterAnswer } from '../workflow-handlers-resume-decision-hold';
import { assertTaskNotStopping, claimQuestionAnswerSlot } from '../workflow-handlers-resume-guards';

const log = createLogger('routes:workflow:declaration-addition');

/** The only question an agent raises from a saved question.md (dedicated ones use their own). */
const AGENT_QUESTION_CAUSE = 'file_saved:question';
const IMPLEMENTATION_STATUSES = new Set(['plan_approved', 'in_progress']);

/** A person's request, already validated by the route. */
export interface DeclarationAdditionRequest {
  taskId: number;
  /** Normalized single-file paths. / 検査済みのパス */
  files: string[];
  reason: string;
  /** `X-Rapitas-Source` in lower case. / 発行元 */
  source: string;
  /** Label recorded as who answered. / 記録する回答者 */
  sourceLabel: string;
}

/** What the addition did. */
export interface DeclarationAdditionResult {
  taskId: number;
  workflowStatus: WorkflowStatus;
  added: string[];
  alreadyDeclared: string[];
}

/** Throw unless the pending pause is the implementer's own continuation question. */
async function assertImplementationQuestion(taskId: number): Promise<void> {
  const where = { taskId, toStatus: 'awaiting_question' };
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
  const select = { cause: true, fromStatus: true, metadata: true };
  const latest = await prisma.workflowTransition.findFirst({ where, orderBy, select });
  // NOTE: A reconciler-restored pause carries no origin; the question it restored does.
  const origin =
    latest?.cause === RESTORE_QUESTION_PAUSE_CAUSE
      ? await prisma.workflowTransition.findFirst({
          where: { ...where, cause: { not: RESTORE_QUESTION_PAUSE_CAUSE } },
          orderBy,
          select,
        })
      : latest;
  const meta = readQuestionMetadata(latest?.metadata);
  const previous =
    typeof meta.previousStatus === 'string' ? meta.previousStatus : (latest?.fromStatus ?? null);
  const kind =
    typeof meta.kind === 'string'
      ? meta.kind
      : resolveExplicitOrDefaultKind({ cause: origin?.cause, currentStatus: previous });
  if (
    origin?.cause !== AGENT_QUESTION_CAUSE ||
    kind !== 'execution_continuation' ||
    !IMPLEMENTATION_STATUSES.has(previous ?? '')
  ) {
    throw new ConflictError('実装中の実行継続の質問ではありません', 'not_implementation_question');
  }
}

/** The answer kept in question.md and on the transition, so later plans keep the files. */
function answerText(request: DeclarationAdditionRequest): string {
  const files = request.files.map((f) => `- ${f}`).join('\n');
  return `計画の宣言（files）に次のファイルを追加して実装を続けてください（${request.sourceLabel}）。\n${files}\n理由: ${request.reason}`;
}

async function applyLocked(
  request: DeclarationAdditionRequest,
): Promise<DeclarationAdditionResult> {
  const { taskId, files, reason, source, sourceLabel } = request;
  const task = await resolveTaskWorkflowState(taskId);
  if (!task) throw new NotFoundError('Task not found');
  if (task.workflowStatus !== 'awaiting_question') {
    throw new ConflictError('タスクは質問待ちではありません', 'not_awaiting_question');
  }
  // A person's decision supersedes a stop that sealed the pause (task 944).
  const stopOverridden = await assertTaskNotStopping(taskId, {
    actor: 'user',
    stopOverride: true,
  });
  await assertImplementationQuestion(taskId);

  const plan = await prisma.workflowFile.findUnique({
    where: { taskId_fileType: { taskId, fileType: 'plan' } },
    select: { id: true, content: true, sha256: true, updatedAt: true },
  });
  if (!plan) throw new ConflictError('計画がありません', 'plan_missing');
  const rewrite = addFilesToDeclaration(plan.content, files);
  if (!rewrite.ok) {
    throw new ConflictError('計画の宣言を読めません', 'plan_declaration_unreadable');
  }
  const { added, alreadyDeclared } = rewrite;

  await claimQuestionAnswerSlot(taskId);
  if (added.length > 0) {
    try {
      await writeWorkflowFile(taskId, 'plan', rewrite.content, {
        id: plan.id,
        sha256: plan.sha256,
        updatedAt: plan.updatedAt,
      });
    } catch (err) {
      if (!(err instanceof WorkflowFileVersionConflictError)) throw err;
      throw new ConflictError('計画が読み取り後に書き換わりました', 'plan_changed');
    }
    // Logged before the resume: if that fails, this is the only trace until a retry.
    log.info({ taskId, added, reason, source }, 'Files added to the plan declaration');
  }

  const resumed = await applyResumeFromQuestionAnswerLocked({
    taskId,
    actor: 'user',
    answer: answerText(request),
    extraMetadata: {
      kind: 'execution_continuation',
      sourceLabel,
      routing: 'resume',
      ...(stopOverridden ? { stopOverridden: true } : {}),
      declarationAddition: { files, added, alreadyDeclared, reason, by: sourceLabel, source },
    },
  });
  return { taskId, workflowStatus: resumed.toStatus, added, alreadyDeclared };
}

/**
 * Add the files to the approved plan's declaration and resume the implementer.
 *
 * @param request - Validated request. / 検査済みの依頼
 * @returns The resumed status and what was added / 復帰した状態と追加分
 * @throws {NotFoundError} The task does not exist. / タスクがない
 * @throws {ConflictError} State, question, plan, declaration, stop or race (`code` names it)
 *   / 状態・質問・計画・宣言・停止・競合
 */
export async function applyDeclarationAddition(
  request: DeclarationAdditionRequest,
): Promise<DeclarationAdditionResult> {
  const result = await withTaskLifecycleLock(request.taskId, () => applyLocked(request));
  // Same follow-ups as answer-question, outside the non-reentrant lock.
  await releaseHaltOnHumanAnswer(request.taskId, answerText(request), request.sourceLabel).catch(
    () => false,
  );
  await reconcileDecisionsAfterAnswer(request.taskId, 'answer');
  return result;
}
