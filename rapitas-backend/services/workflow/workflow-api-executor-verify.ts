/**
 * workflow-api-executor-verify
 *
 * Saves an API agent's verify.md through the same save the CLI path's HTTP PUT
 * uses (task 1689), so the validator, the independent diff review, the verifier
 * eligibility and commit/PR run in one order for both. Closes the run first and
 * reports the task's real state. Not responsible for any of those gates.
 */
import { existsSync } from 'node:fs';
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { finalizeExecution } from './workflow-api-executor-finalize';
import { getVerifyFileSaver } from './verify-save-port';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';

const log = createLogger('workflow-api-executor');

/** haltReason of a review hold (review-hold-state.ts), without loading that module. */
const REVIEW_HOLD_HALT_REASON = 'awaiting_review_decision';

/**
 * Worktree and branch of the task's latest run, so the verifier session of the
 * API path points the commit step at the task's own branch.
 *
 * @param configId - Developer-mode config of the task / タスクの開発設定ID
 * @returns Values for the new session, empty when no usable worktree exists / 引き継ぐ値
 */
export async function inheritedWorktree(
  configId: number,
): Promise<{ worktreePath?: string; branchName?: string }> {
  // NOTE: A failed read only loses the copy: the review and commit stages still
  // look up the latest session that has a worktree.
  let previous: { worktreePath: string | null; branchName: string | null } | null = null;
  try {
    previous = await prisma.agentSession.findFirst({
      where: { configId, worktreePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { worktreePath: true, branchName: true },
    });
  } catch (err) {
    log.warn({ err, configId }, '[WorkflowAPIExecutor] Could not read the previous worktree');
  }
  if (!previous?.worktreePath || !existsSync(previous.worktreePath)) return {};
  return {
    worktreePath: previous.worktreePath,
    ...(previous.branchName ? { branchName: previous.branchName } : {}),
  };
}

/**
 * Close the run, save verify.md through the shared pipeline and report the result.
 *
 * The run is closed BEFORE the save: a still-running run makes the eligibility
 * gate defer, and this path has no epilogue that would judge it again. The
 * caller must not write the execution as completed afterwards — the pipeline may
 * have marked it failed.
 *
 * @param params - Run context and the cleaned report / 実行情報と整形後の本文
 * @returns The phase result with the task's real workflow status / 実際の状態を持つ結果
 * @throws {Error} When the save rejects the report, or a pipeline stage throws / 保存の拒否・失敗
 */
export async function saveAPIVerify(params: {
  taskId: number;
  transition: RoleTransition;
  content: string;
  output: string;
  modelName: string | undefined;
  language: 'ja' | 'en';
  executionTimeMs: number;
  executionId: number;
  sessionId: number;
  assertOwnership?: () => void;
}): Promise<WorkflowAdvanceResult> {
  const { taskId, transition, content, output, executionId, assertOwnership } = params;
  await finalizeExecution(executionId, 'completed', {
    output: output.substring(0, 10000),
    executionTimeMs: params.executionTimeMs,
    ...(params.modelName ? { modelName: params.modelName } : {}),
  });
  await prisma.agentSession.update({
    where: { id: params.sessionId },
    data: { status: 'completed', completedAt: new Date() },
  });

  // handleSaveFile itself, injected by the routes layer (verify-save-port).
  const saveFile = getVerifyFileSaver();
  assertOwnership?.();
  const set = { status: 200 };
  const response = (await saveFile({
    params: { taskId: String(taskId), fileType: 'verify' },
    body: { content, language: params.language },
    set,
    assertOwnership,
  })) as { error?: string; workflowStatus?: string; reviewOutcome?: string };
  if (set.status >= 400) {
    throw new Error(response.error ?? `verify.md の保存が拒否されました (${set.status})`);
  }

  // The save is done: an unreadable row must not turn it into a failed run
  // (that would start a provider fallback beside a finished verification).
  let task: { workflowStatus: string | null; status: string; haltReason: string | null } | null =
    null;
  try {
    task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true, status: true, haltReason: true },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[WorkflowAPIExecutor] Saved verify.md but could not read back');
  }
  const held = task?.haltReason === REVIEW_HOLD_HALT_REASON;
  const blocked = task ? task.status === 'blocked' : response.reviewOutcome === 'blocked';
  const success = held || !blocked;

  return {
    success,
    role: transition.role,
    status: (task?.workflowStatus ??
      response.workflowStatus ??
      'in_progress') as WorkflowAdvanceResult['status'],
    ...(success ? {} : { error: '検証に合格せず、タスクはブロックされました' }),
    output: output.substring(0, 2000),
    executionId,
  };
}
