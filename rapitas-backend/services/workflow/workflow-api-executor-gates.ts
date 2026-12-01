/**
 * workflow-api-executor-gates
 *
 * The gate before the API path's artifact save: the critic-rejection guard.
 * verify.md's honesty gate and review live in the HTTP save pipeline. Not
 * responsible for writing the artifact or advancing the task status.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';
import { finalizeExecution } from './workflow-api-executor-finalize';

const log = createLogger('workflow-api-executor');

/** The run the gate closes out when it stops the phase. */
interface GateRun {
  taskId: number;
  transition: RoleTransition;
  output: string;
  executionTimeMs: number;
  executionId: number;
  sessionId: number;
}

/**
 * Stop the save when the phase critic rejected this artifact mid-run.
 *
 * @param params - Run context, the artifact type and the run's start / 実行情報と開始時刻
 * @returns The result to return early, or null to continue / 早期終了の結果か null
 */
export async function runCriticRejectionGate(
  params: GateRun & { outputFile: NonNullable<RoleTransition['outputFile']>; startTime: number },
): Promise<WorkflowAdvanceResult | null> {
  const {
    taskId,
    transition,
    outputFile,
    startTime,
    output,
    executionTimeMs,
    executionId,
    sessionId,
  } = params;
  // Critic-rejection guard: mirror the CLI executor — if the phase critic
  // already bounced this phase's artifact while the API call was running,
  // saving the output would resurrect the rejected content.
  const { criticRejectedSince } = await import('./phase-critic/critic-rejection-guard');
  if (await criticRejectedSince(taskId, outputFile, new Date(startTime))) {
    log.warn(
      { taskId, role: transition.role, outputFile },
      '[WorkflowAPIExecutor] Critic rejected this artifact mid-run — skipping save (would resurrect the rejected content)',
    );
    await finalizeExecution(executionId, 'completed', {
      output: output.substring(0, 10000),
      executionTimeMs,
    }).catch(() => {});
    await prisma.agentSession
      .update({
        where: { id: sessionId },
        data: {
          status: 'completed',
          completedAt: new Date(),
          errorMessage:
            '品質批評ゲートが成果物を差し戻したため、この実行の保存はスキップされました。',
        },
      })
      .catch(() => {});
    return {
      success: false,
      role: transition.role,
      status: transition.nextStatus,
      error: 'Phase critic rejected the artifact; a regeneration run will replace it.',
      executionId,
    };
  }
  return null;
}
