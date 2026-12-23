/**
 * Adoption Checks
 *
 * The last checks before the stale-question timeout adopts a recommendation:
 * the completion criteria are still the asked ones, and the task does not change
 * a screen (screen choices are left to a person, task 2258). Not responsible for
 * classifying the question or for placing holds and notices.
 */
import { prisma } from '../../../config/database';
import { keptPartHasScreen } from '../screen-mock/screen-mock-split-scope';
import { alreadyChosen } from '../screen-mock/screen-mock-store';
import { extractTaskFit } from '../task-fit/task-fit';
import { checkCriteriaRevision } from './criteria-revision-check';
import type { StaleQuestionDecision } from './question-timeout-classify';

/**
 * Whether the task changes a screen, judged by the same records that raise a mock.
 *
 * NOTE: research.md is read directly, not through readWorkflowFile, which reports
 * a failed read as "no file" and would let the adoption through.
 */
async function isScreenChangeTask(taskId: number): Promise<boolean> {
  // A chosen mock counts even when research missed the flag (screen-mock-backstop).
  if (await alreadyChosen(taskId)) return true;
  const research = await prisma.workflowFile.findFirst({
    where: { taskId, fileType: 'research' },
    orderBy: { updatedAt: 'desc' },
    select: { content: true },
  });
  if (extractTaskFit(research?.content ?? '')?.changesScreen !== true) return false;
  return keptPartHasScreen(taskId);
}

/**
 * Turn an adoption into a hold or a notice when a person must decide instead.
 * Decisions other than `adopt` pass through unchanged.
 *
 * @param taskId - Task / タスクID
 * @param pause - The pause being answered / 停止記録
 * @param decision - What the classification chose / 分類の結果
 * @returns The decision to act on / 実行する判定
 * @throws The database error when a read fails, so the pass retries / 読み取りに失敗した場合
 */
export async function checkStaleAdoption(
  taskId: number,
  pause: Parameters<typeof checkCriteriaRevision>[2],
  decision: StaleQuestionDecision,
): Promise<StaleQuestionDecision> {
  const checked = await checkCriteriaRevision(prisma, taskId, pause, decision);
  if (checked.action !== 'adopt') return checked;
  return (await isScreenChangeTask(taskId)) ? { action: 'notify', reason: 'marked' } : checked;
}
