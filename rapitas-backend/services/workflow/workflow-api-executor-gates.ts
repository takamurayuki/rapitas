/**
 * workflow-api-executor-gates
 *
 * The gates around the API path's artifact save: the critic-rejection guard
 * before it and the verify.md honesty/self-repair gate after it. Not
 * responsible for writing the artifact or advancing the task status.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';
import { writeBlockedStatusDurable } from './durable-blocked-write';
import { finalizeExecution } from './workflow-api-executor-finalize';

const log = createLogger('workflow-api-executor');

/** The run both gates close out when they stop the phase. */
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

/**
 * Validate a saved verify.md and bounce or block it on failure.
 *
 * @param params - Run context, the persisted report and the ownership check / 実行情報と保存本文
 * @returns `blockedResult` to return early, else the status to advance to / 早期終了か次の状態
 * @throws {ExecutionCancelledError} When ownership was revoked / 所有権を失った場合
 */
export async function runVerifyOutputGate(
  params: GateRun & { persistedOutput: string; assertOwnership?: () => void },
): Promise<
  | { blockedResult: WorkflowAdvanceResult }
  | {
      blockedResult?: undefined;
      nextStatus: string;
      repairEntryStatus: WorkflowAdvanceResult['status'] | undefined;
    }
> {
  const {
    taskId,
    transition,
    persistedOutput,
    output,
    executionTimeMs,
    executionId,
    sessionId,
    assertOwnership,
  } = params;
  let resolvedNextStatus: string = transition.nextStatus;
  let repairEntryStatus: WorkflowAdvanceResult['status'] | undefined;
  if (transition.outputFile === 'verify') {
    const { validateVerify } = await import('./phase-output-validator');
    const { loadPlanContentForVerify } = await import('./plan-for-verify');
    const { loadMeasuredVerification } = await import('./verify-claim-loader');
    const verifyValidation = validateVerify(
      persistedOutput,
      await loadPlanContentForVerify(taskId),
      await loadMeasuredVerification(taskId, persistedOutput),
    );
    assertOwnership?.();
    if (!verifyValidation.ok && verifyValidation.severity >= 80) {
      const { attemptVerifyRepair } = await import('./verify-self-repair');
      // CAS snapshot: the repair's compare-and-swap needs the status the
      // task is ACTUALLY at right now (the verifier's entry status —
      // transition.nextStatus is not persisted yet at this point, so
      // passing it would make every legitimate bounce read as stale).
      const live = await prisma.task
        .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
        .catch(() => null);
      const repair = await attemptVerifyRepair(
        taskId,
        live?.workflowStatus ?? null,
        verifyValidation.summary,
        persistedOutput,
      );
      if (repair.bounced && repair.newStatus) {
        resolvedNextStatus = repair.newStatus;
        repairEntryStatus = repair.newStatus as WorkflowAdvanceResult['status'];
      } else if (repair.stale) {
        // The workflow moved past the evaluated status while this verdict
        // was computed — do not advance to verify_done AND do not block.
        log.warn(
          { taskId, summary: verifyValidation.summary },
          '[WorkflowAPIExecutor] stale verify failure — workflow moved on; skipping block',
        );
        await finalizeExecution(executionId, 'completed', {
          output: output.substring(0, 10000),
          executionTimeMs,
        }).catch(() => {});
        return {
          blockedResult: {
            success: false,
            role: transition.role,
            status: transition.nextStatus,
            error: '検証結果が古いため適用しませんでした（ワークフローは先へ進んでいます）',
          },
        };
      } else {
        // Exhausted — block; do NOT advance to verify_done. This write is
        // what actually STOPS the verify self-repair loop, so a swallowed
        // failure here (mirroring the workflow-orchestrator plan-replan
        // incident) could let it re-enter on the next poll. Retry once,
        // then notify a human on continued failure.
        await writeBlockedStatusDurable({
          taskId,
          log,
          source: 'WorkflowAPIExecutor',
          notification: {
            title: 'ブロック処理の書き込みに失敗',
            message: `タスク #${taskId} を blocked にする更新が2回失敗しました（検証自己修復の上限到達）。手動確認が必要です。`,
          },
        });
        await finalizeExecution(executionId, 'completed', {
          output: output.substring(0, 10000),
          executionTimeMs,
        }).catch(() => {});
        await prisma.agentSession
          .update({
            where: { id: sessionId },
            data: {
              status: 'failed',
              completedAt: new Date(),
              errorMessage: `検証に失敗したためブロックしました: ${verifyValidation.summary}`,
            },
          })
          .catch(() => {});
        return {
          blockedResult: {
            success: false,
            role: transition.role,
            status: transition.nextStatus,
            error: verifyValidation.summary,
            executionId,
          },
        };
      }
    }
  }

  return { nextStatus: resolvedNextStatus, repairEntryStatus };
}
