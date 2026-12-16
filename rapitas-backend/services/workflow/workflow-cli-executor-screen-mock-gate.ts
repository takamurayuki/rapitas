/**
 * Workflow CLI Executor Screen-Mock Gate
 *
 * Runs the check of the finished screen (#1919) on the path after the agent's own run, before the
 * commit/push/PR step, so a screen-changing task cannot reach a PR without the person's check on
 * either path (task 1954). Not responsible for asking the question (screen-mock-result-question.ts).
 */
import type { CompletionReviewReceipt } from './requirement-replan-commit';

/**
 * Decide whether the CLI epilogue may go on to commit and make the PR.
 *
 * @param taskId - Task / タスク
 * @param completionReceipt - Review receipt stored with the question so the answer can resume / 回答後の再開に要る受領書
 * @param currentWfStatus - The task's live status, the one the question is raised from / 質問を出す元の現在の状態
 * @returns null when no check is owed; otherwise the status the epilogue reports while it stops:
 *   `awaiting_question` once the question is raised, the live status when the task is held / 続行なら null、停止なら報告する状態
 * @throws The error of an unreadable chosen mock or a failed read, so no PR is made on a guess / 読めない場合は例外
 */
export async function gateScreenMockBeforeCliPr(
  taskId: number,
  completionReceipt: CompletionReviewReceipt,
  currentWfStatus: string,
): Promise<string | null> {
  // NOTE: Loaded on demand, like the other gates of the epilogue, to avoid an import cycle.
  const { gateScreenMockResult } = await import('./screen-mock/screen-mock-result-question');
  const gate = await gateScreenMockResult({
    taskId,
    completionReceipt,
    fromStatus: currentWfStatus,
  });
  if (gate === 'pass') return null;
  // NOTE: `asked` and `held` both stop. A claim lost to another writer is `held` too: the PR must
  // not be made when the question could not be raised.
  return gate === 'asked' ? 'awaiting_question' : currentWfStatus;
}
