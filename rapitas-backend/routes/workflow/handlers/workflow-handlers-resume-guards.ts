/**
 * Workflow Handlers / Resume Guards
 *
 * The competing-answer guards an `awaiting_question` answer must pass: no stop
 * on record, the question not superseded, and a single winner. Routing the
 * answer belongs to workflow-handlers-resume-dispatch.ts.
 */
import { prisma, createLogger } from '../../../config';
import { ConflictError } from '../../../middleware/error-handler';
import { isLatestExecutionCancelled } from '../../../services/workflow/publication-cancellation-guard';
import { readWorkflowFile } from '../../../services/workflow/workflow-file-utils';
import {
  assertThemeRunningInTx,
  type ThemeGateTx,
} from '../../../services/workflow/delegated-answer-theme-gate';
import type { ApplyQuestionAnswerByKindParams } from './workflow-handlers-resume-dispatch';

// NOTE: Logger name unchanged from before the split.
const log = createLogger('routes:workflow:resume-dispatch');

/**
 * Guard 1/4: reject when the task's latest execution is cancelled/a stop is
 * on record. Called twice (before and after the reads below) — a stop may
 * land while those reads are in flight.
 *
 * `allowOverride` opens the one documented escape hatch (task 944). A stop
 * recorded while the task was ALREADY paused on a question seals the pause
 * shut: `isLatestExecutionCancelled` clears only once a newer execution
 * starts, and the scheduler never selects an `awaiting_question` task
 * (`heldAwaitingQuestion`), so no execution can start — both ways out of the
 * pause reject here forever and the task is stuck, invisible. A human
 * answering IS the instruction to continue, so it supersedes the stop; the
 * caller records that it did.
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param override - The answer's actor/override request, when it may claim the escape hatch. / 上書き要求
 * @returns True when a stop was on record and was overridden. / 停止を上書きしたら true
 * @throws {ConflictError} `task_stopping` when a stop is on record and may not be overridden.
 */
export async function assertTaskNotStopping(
  taskId: number,
  override?: Pick<ApplyQuestionAnswerByKindParams, 'actor' | 'stopOverride'>,
): Promise<boolean> {
  if (!(await isLatestExecutionCancelled(taskId))) return false;
  // The task read behind this only happens once a stop is actually on record.
  if (!override || !(await isStopOverrideAllowed(taskId, override))) {
    throw new ConflictError('タスクの実行が停止されています', 'task_stopping');
  }
  log.warn({ taskId }, '[resume-dispatch] human answer supersedes an unresumed stop (task 944)');
  return true;
}

/**
 * Whether this answer is entitled to override an on-record stop.
 *
 * Two conditions, both required. `actor==='user'` keeps the escape hatch away
 * from the unattended auto-answer heal pass, which answers as `system` and
 * must stay subject to the stop. Still being in `awaiting_question` is what
 * makes it the sealed-pause case at all — a task that already advanced out of
 * the pause is not stuck, so its stop still means what it says.
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param params - The answer's actor and whether its caller asked to override. / 回答のactorと上書き要求
 * @returns True when the stop may be overridden. / 上書きを許す場合 true
 */
async function isStopOverrideAllowed(
  taskId: number,
  params: Pick<ApplyQuestionAnswerByKindParams, 'actor' | 'stopOverride'>,
): Promise<boolean> {
  if (params.stopOverride !== true || params.actor !== 'user') return false;
  const task = await prisma.task
    .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
    .catch(() => null);
  return task?.workflowStatus === 'awaiting_question';
}

/**
 * Guard 2/4: reject when a NEWER `awaiting_question` pause has superseded
 * the one this call captured (e.g. a heal pass re-paused after the caller
 * read the question).
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param capturedTransitionId - `WorkflowTransition.id` of the pause the caller answered. / 捕捉した遷移ID
 * @throws {ConflictError} `question_outdated` when a newer pause exists.
 */
export async function assertQuestionNotOutdated(
  taskId: number,
  capturedTransitionId: number,
): Promise<void> {
  const latestPause = await prisma.workflowTransition.findFirst({
    where: { taskId, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true },
  });
  if (latestPause?.id !== capturedTransitionId) {
    throw new ConflictError('この質問は既に別の質問に置き換わっています', 'question_outdated');
  }
}

/**
 * The question an unattended caller read and means to answer (task 1654):
 * the pause it saw and the question.md body it will write its note into.
 */
export interface ExpectedQuestionVersion {
  /** `WorkflowTransition.id` of the pause read. / 読んだ停止記録ID */
  pauseTransitionId: number;
  /** question.md body expected, compared exactly. / 期待する質問の本文 */
  content: string;
}

/**
 * Guard 2b/4: reject an unattended answer whose question changed since it was
 * read — a newer pause, or a replaced question.md body. Runs inside the task
 * lock, so a selection read from an old question never lands on a new one.
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param pauseTransitionId - The pause the dispatch resolved. / 現在の停止記録ID
 * @param expected - The version the caller read. / 呼び出し側が読んだ版
 * @throws {ConflictError} `question_outdated` when the pause or body differs.
 */
export async function assertQuestionVersion(
  taskId: number,
  pauseTransitionId: number,
  expected: ExpectedQuestionVersion,
): Promise<void> {
  const changed =
    pauseTransitionId !== expected.pauseTransitionId ||
    (await readWorkflowFile(taskId, 'question')) !== expected.content;
  if (changed) {
    throw new ConflictError('この質問は既に別の質問に置き換わっています', 'question_outdated');
  }
}

/**
 * Guard 3/4: compare-and-swap claim on the pause — only proceed while
 * `task.workflowStatus` is still exactly `awaiting_question`. A concurrent
 * answer landing first flips the affected-row count to 0.
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param expectedUpdatedAt - The auto-answer's snapshot of `Task.updatedAt`; any write since loses the slot. / 自動回答が見た更新時刻
 * @param requireThemeRunning - ラピの委任回答だけが指定し、テーマが停止中なら確定しない / 委任回答のテーマ条件
 * @throws {ConflictError} `question_already_answered` when the CAS touch affects 0 rows.
 * @throws {ConflictError} `theme_paused` when `requireThemeRunning` and the theme is held.
 */
export async function claimQuestionAnswerSlot(
  taskId: number,
  expectedUpdatedAt?: Date,
  requireThemeRunning?: boolean,
): Promise<void> {
  const where = {
    id: taskId,
    workflowStatus: 'awaiting_question',
    ...(expectedUpdatedAt && { updatedAt: expectedUpdatedAt }),
  };
  if (!requireThemeRunning) {
    const cas = await prisma.task.updateMany({ where, data: { updatedAt: new Date() } });
    if (cas.count === 0) throw questionAlreadyAnswered();
    return;
  }
  // NOTE: The CAS writes first so the theme is read while this transaction
  // holds SQLite's write lock: a pause either committed before (and is seen)
  // or waits until after the confirmation. Reading first would leave a gap.
  // Everything the answer writes comes after this claim, so a rollback here
  // leaves the question waiting with nothing written (task 1746, D5).
  await prisma.$transaction(async (tx) => {
    const cas = await tx.task.updateMany({ where, data: { updatedAt: new Date() } });
    if (cas.count === 0) throw questionAlreadyAnswered();
    await assertThemeRunningInTx(tx as unknown as ThemeGateTx, taskId);
  });
}

/** @returns The conflict raised when an answer lost the race. / 回答済みの競合エラー */
export function questionAlreadyAnswered(): ConflictError {
  return new ConflictError('この質問は既に回答済みです', 'question_already_answered');
}
