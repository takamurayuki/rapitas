/**
 * Verify publication settle
 *
 * Wraps one publication with its owner and writes how it ended. `passed` needs
 * positive evidence: everything that was asked for happened, or there was
 * nothing to publish. Not responsible for publishing.
 *
 * NOTE: The route layer's no-change classifier is injected — services must not
 * import routes.
 */
import { PR_CREATION_IN_FLIGHT_ERROR } from '../pr-in-flight-wait';
import { PUBLICATION_CANCELLED_ERROR } from '../publication-cancellation-guard';
import type { AutoCommitPRResult } from '../publish/workflow-auto-commit-types';
import { afterRunExecution, withStageOwner } from './stage-owner';
import { recordStagesSettled, traceVerifyStage, withVerifyStageTask } from './stage-recorder';
import type { VerifySettleOutcome } from './stage-types';

type NoChange = (input: { errorBlob: string; filesChanged: number | undefined }) => boolean;

const disabled = ({ requested }: AutoCommitPRResult) =>
  !!requested && !requested.autoCommit && !requested.autoCreatePR && !requested.autoMergePR;

/**
 * @param result - What the publication returned / 公開の結果
 * @param isNoChange - The pipeline's own "nothing to publish" classifier / 差分なしの判定
 * @returns How to record it / 終了記録
 */
export function classifyPublication(
  result: AutoCommitPRResult,
  isNoChange: NoChange,
): { outcome: VerifySettleOutcome; reason?: string } {
  const { requested, autoCommitResult: commit, autoPRResult: pr, error } = result;
  if (error === PUBLICATION_CANCELLED_ERROR) return { outcome: 'stopped', reason: error };
  if (result.outageWait === 'waiting' || pr?.error === PR_CREATION_IN_FLIGHT_ERROR) {
    return { outcome: 'held', reason: pr?.error };
  }
  // No `requested` means it threw before reading the policy and swallowed it.
  if (!requested || error || result.verificationBlocked || result.outageWait === 'record_failed') {
    return { outcome: 'failed', reason: error ?? pr?.error };
  }
  const happened = (done: { success: boolean; error?: string } | undefined) =>
    !!done?.success ||
    isNoChange({ errorBlob: done?.error ?? '', filesChanged: commit?.filesChanged });
  if (requested.autoCommit && !happened(commit)) {
    return { outcome: 'failed', reason: commit?.error };
  }
  if (requested.autoCreatePR && !happened(pr)) return { outcome: 'failed', reason: pr?.error };
  return { outcome: 'passed' };
}

/**
 * @param taskId - Task id / タスクID
 * @param run - The publication / 公開処理
 * @param isNoChange - No-change classifier / 差分なしの判定
 * @returns The publication's result, unchanged / 公開の結果
 * @throws Whatever `run` throws, after recording it as failed / `run` の例外を再送出
 */
export function settlePublication(
  taskId: number,
  run: () => Promise<AutoCommitPRResult>,
  isNoChange: NoChange,
): Promise<AutoCommitPRResult> {
  return withStageOwner(
    taskId,
    () => afterRunExecution(taskId),
    () =>
      withVerifyStageTask(taskId, async () => {
        let result: AutoCommitPRResult;
        try {
          result = await run();
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          recordStagesSettled(taskId, 'failed', reason);
          throw error;
        }
        // Nothing to run still has to leave a stage, or the run could never be 完了.
        if (disabled(result)) {
          await traceVerifyStage(
            taskId,
            'pre_save_check',
            async () => null,
            () => ({ result: 'skipped', reason: '自動化がすべて無効です' }),
          );
        }
        const { outcome, reason } = classifyPublication(result, isNoChange);
        recordStagesSettled(taskId, outcome, reason);
        return result;
      }),
  );
}
