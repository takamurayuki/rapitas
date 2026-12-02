/**
 * Workflow Handlers / Resume auto-answer guard
 *
 * The no-reply auto-answer (workflow-reconciler-question-auto-answer.ts)
 * decides from a snapshot taken before it enters the answer dispatcher. This
 * module re-checks that snapshot inside the dispatcher's task lifecycle lock
 * (task 1537): the same pause, the same question file version, and still not
 * a question that must be left to a person. Only then does the auto-answer
 * claim the answer slot and append its note — with a versioned write, so a
 * person's replacement of the question always wins.
 */
import { prisma } from '../../../config';
import { ConflictError } from '../../../middleware/error-handler';
import { questionNeedsHuman } from '../../../services/supervision/decision-inbox-question';

/** What the auto-answer saw when it chose to adopt the recommendation. */
export interface AutoAnswerSnapshot {
  /** `WorkflowTransition.id` of the pause being answered. */
  pauseTransitionId: number;
  /** The question.md version the note is appended to. */
  file: { id: number; sha256: string; updatedAt: Date; content: string };
  /** `Task.updatedAt` at the scan; the answer slot is claimed only on this version. */
  taskUpdatedAt?: Date;
  /** The 自動採用 note appended to question.md. */
  noteBlock: string;
}

/**
 * Refuse a stale auto-answer: a newer pause, a replaced or edited question,
 * or a question that now needs a person.
 *
 * @param taskId - Task being auto-answered / 対象タスク
 * @param snapshot - What the auto-answer decided from / 判断時のスナップショット
 * @param currentPauseId - The dispatcher's latest pause id / 最新の待機遷移ID
 * @throws {ConflictError} `auto_answer_stale` or `auto_answer_needs_human` / 古い・人の判断が必要
 */
export async function assertAutoAnswerStillCurrent(
  taskId: number,
  snapshot: AutoAnswerSnapshot,
  currentPauseId: number,
): Promise<void> {
  if (currentPauseId !== snapshot.pauseTransitionId) {
    throw new ConflictError('自動採用の対象の質問が置き換わりました', 'auto_answer_stale');
  }
  const file = await prisma.workflowFile.findFirst({
    where: { taskId, fileType: 'question' },
    select: { id: true, sha256: true, updatedAt: true, content: true },
  });
  if (
    !file ||
    file.id !== snapshot.file.id ||
    file.sha256 !== snapshot.file.sha256 ||
    file.updatedAt.getTime() !== snapshot.file.updatedAt.getTime()
  ) {
    throw new ConflictError('自動採用の対象の質問が更新されました', 'auto_answer_stale');
  }
  if (questionNeedsHuman(file.content)) {
    throw new ConflictError('この質問は人の判断が必要です', 'auto_answer_needs_human');
  }
}

/**
 * Append the auto-answer note to the exact question version that was judged.
 * Called after the answer slot is claimed, inside the same lock.
 *
 * @param taskId - Task being auto-answered / 対象タスク
 * @param snapshot - What the auto-answer decided from / 判断時のスナップショット
 * @throws {Error} When the question changed since the snapshot / 版が変わっていた場合
 */
export async function appendAutoAnswerNote(
  taskId: number,
  snapshot: AutoAnswerSnapshot,
): Promise<void> {
  // NOTE: imported lazily — many tests stub workflow-file-utils without writeWorkflowFile, and a
  // static import here would break every file that loads the answer dispatcher.
  const { writeWorkflowFile } = await import('../../../services/workflow/workflow-file-utils');
  await writeWorkflowFile(taskId, 'question', `${snapshot.file.content}${snapshot.noteBlock}`, {
    id: snapshot.file.id,
    sha256: snapshot.file.sha256,
    updatedAt: snapshot.file.updatedAt,
  });
}
