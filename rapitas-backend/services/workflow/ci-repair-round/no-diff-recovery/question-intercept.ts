/**
 * ci-repair-round / no-diff-recovery / question-intercept
 *
 * Before an agent's question.md is persisted: in a no-diff CI-repair round,
 * recover (re-run / update) instead of stopping for a person. Questions that
 * ask for a gate or plan decision are never replaced. Not responsible for the
 * recovery itself (recovery.ts).
 */
import { createLogger } from '../../../../config/logger';
import { parseQuestionOptionsBlock } from '../../question-options-parser';
import { recoverCiNoDiff, resumeRecoveryHold, type RecoveryDeps } from './recovery';

const log = createLogger('workflow:ci-no-diff-question');

/** Response body returned instead of saving the question. */
export interface InterceptedQuestionBody extends Record<string, unknown> {
  success: true;
  questionSaved: false;
  workflowStatus: 'verify_done';
  message: string;
}

const INTERCEPTED: InterceptedQuestionBody = {
  success: true,
  questionSaved: false,
  workflowStatus: 'verify_done',
  message:
    'CI の修正に差分が無いため、仕組みが失敗したジョブの再実行か PR の更新を行いました。質問は保存していません。再送せず、このまま終了してください。',
};

/**
 * Whether a question may be replaced by an automatic recovery.
 *
 * @param content - question.md body / question.md 本文
 * @returns False for gate/plan decisions and for an options block that cannot be read / 置き換え可否
 */
export function isReplaceableQuestion(content: string): boolean {
  if (!content.includes('```json:options')) return true;
  const block = parseQuestionOptionsBlock(content);
  if (!block) return false;
  return !block.questions.some((q) => q.options.some((o) => o.mutatesGate || o.planRevision));
}

/**
 * Recover instead of saving the question, when the task allows it. Never throws.
 *
 * @param taskId - Task saving the question / 質問を保存するタスク
 * @param content - question.md body / question.md 本文
 * @param deps - Deps override (tests) / 依存の差し替え
 * @returns The response body to send without saving, or null to save as before / 保存しない場合の応答
 */
export async function interceptCiNoDiffQuestion(
  taskId: number,
  content: string,
  deps?: RecoveryDeps,
): Promise<InterceptedQuestionBody | null> {
  try {
    if (!isReplaceableQuestion(content)) return null;
    // A re-sent question (curl retry) must not be saved over a task already waiting on CI.
    const handled =
      (await resumeRecoveryHold(taskId, deps)) || (await recoverCiNoDiff(taskId, deps)).recovered;
    if (!handled) return null;
    log.info({ taskId }, '[ci-no-diff] question replaced by an automatic recovery');
    return INTERCEPTED;
  } catch (err) {
    log.warn({ err, taskId }, '[ci-no-diff] intercept failed — saving the question');
    return null;
  }
}
