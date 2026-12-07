/**
 * workflow-stage-limit
 *
 * Hard limit for the short workflow preparation stages and the error raised when one is exceeded.
 * Not responsible for timing or logging (workflow-stage-timing) or for settling the queue item
 * (workflow-runner-item-errors).
 */

/** Default limit for a short preparation stage; normal stages end in seconds. */
export const DEFAULT_STAGE_LIMIT_MS = 120_000;

/**
 * Limit applied to the short preparation stages (preflight, plan-guard, context ...).
 * NOTE: read per call so the env override works without a restart-time constant.
 *
 * @returns Limit in milliseconds / 上限（ミリ秒）
 */
export function shortStageLimitMs(): number {
  const raw = Number(process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STAGE_LIMIT_MS;
}

/** A preparation stage did not settle within its limit; the item goes back to the queue. */
export class WorkflowStageTimeoutError extends Error {
  override readonly name = 'WorkflowStageTimeoutError';

  /**
   * @param taskId - Task whose stage hung / 固まったタスクID
   * @param stage - Stage name / 段階名
   * @param elapsedMs - Time waited / 待った時間
   * @param limitMs - The limit that was exceeded / 超えた上限
   */
  constructor(
    readonly taskId: number,
    readonly stage: string,
    readonly elapsedMs: number,
    readonly limitMs: number,
  ) {
    // NOTE: wording avoids "wall-clock"/"timeout" phrases so isWallClockTimeoutError never matches.
    super(
      `Workflow preparation stage "${stage}" stuck for ${elapsedMs}ms (limit ${limitMs}ms) for task ${taskId}`,
    );
  }
}
