/**
 * ci-repair-round / ci-repair-block
 *
 * Settles a CI-repair round whose publication failed (record, block, release
 * the queue item) and builds the round's transition rows. Not responsible for
 * publishing (ci-repair-publish.ts).
 */
import { createLogger } from '../../../config/logger';
import type { RecordTransitionInput } from '../transition-recorder';
import { CI_REPAIR_PUBLISH_FAILED_CAUSE } from './round-state';
import type { CiRepairPublishDeps, CiRepairPublishResult } from './ci-repair-publish';
import { loadDefaultDeps } from './publish-default-deps';

const log = createLogger('workflow:ci-repair-publish');

/**
 * A status-preserving transition row of the implement phase.
 *
 * @param taskId - Task id / タスクID
 * @param status - Current workflow status (null → in_progress) / 現在の状態
 * @param cause - Transition cause / 遷移の理由
 * @param metadata - Evidence / 根拠
 * @param extra - Further fields / 追加項目
 * @returns Input for recordTransition / 記録の入力
 */
export function transition(
  taskId: number,
  status: string | null,
  cause: string,
  metadata: Record<string, unknown>,
  extra: Partial<RecordTransitionInput> = {},
): RecordTransitionInput {
  const s = status ?? 'in_progress';
  return {
    taskId,
    fromStatus: s,
    toStatus: s,
    actor: 'system',
    cause,
    phase: 'implement',
    metadata,
    ...extra,
  };
}

/**
 * Stop a CI-repair round whose publication failed: record
 * `ci_repair_publish_failed` (one-line reason for the supervisor), then block
 * the task so no verifier judges the stale head. Never throws.
 *
 * @param taskId - Task id / タスクID
 * @param result - Failed publication result / 失敗した公開処理の結果
 * @param injected - Deps override (tests) / 依存の差し替え
 */
export async function blockCiRepairRound(
  taskId: number,
  result: CiRepairPublishResult,
  injected?: CiRepairPublishDeps,
): Promise<void> {
  const d = injected ?? (await loadDefaultDeps());
  const status = await d.readWorkflowStatus(taskId).catch(() => null);
  await d.record(
    transition(
      taskId,
      status,
      CI_REPAIR_PUBLISH_FAILED_CAUSE,
      {
        outcome: result.outcome,
        reason: result.reason ?? null,
        localHead: result.localHead ?? null,
        remoteHead: result.remoteHead ?? null,
        dirtyCount: result.dirtyCount ?? null,
        failedHeadSha: result.failedHeadSha ?? null,
      },
      {
        invariantViolation: true,
        invariantMessage: `CI repair fix was not published (${result.outcome}); verifier not started`,
      },
    ),
  );
  // Lost the updatedAt CAS: another path rewrote the task. block re-reads the row, so retry once.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await d.block?.(taskId, `CI修正を公開できなかったため停止しました（${result.outcome}）`);
      break;
    } catch (err) {
      log.warn({ err, taskId, attempt }, '[ci-repair-publish] could not write blocked');
    }
  }
  // NOTE: Task 1599 R3 — released whether or not blocked landed: the runner re-checks
  // isItemStillOwned each pass, and this is a different row from the task's CAS.
  await d.releaseQueueItem?.(taskId, result.outcome).catch((err: unknown) => {
    log.warn({ err, taskId }, '[ci-repair-publish] could not release the queue item');
  });
  log.warn({ taskId, ...result }, '[ci-repair-publish] CI repair round blocked');
}
