/**
 * stop-executions
 *
 * Halts a given set of agent executions on both orchestrators and records the
 * cancellation. Choosing which executions to stop lives in stop-task-agents.
 */

import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { AgentWorkerManager } from './agent-worker-manager';
import { AgentOrchestrator } from './agent-orchestrator';
import { settleStoppedSessions } from './settle-stopped-sessions';
import {
  readStoppedWorktrees,
  sweepStoppedWorktrees,
  type ResidueSweeper,
} from './process-kill/stopped-execution-sweep';

const log = createLogger('stop-task-agents');

/**
 * Stop a set of agent executions and mark them cancelled.
 *
 * CRITICAL: an execution may be owned by EITHER orchestrator:
 *  - the worker-process orchestrator (manual execute-route → AgentWorkerManager
 *    → IPC → worker), or
 *  - the MAIN-process AgentOrchestrator (the workflow / auto-run path:
 *    workflow-cli-executor calls `AgentOrchestrator.getInstance(prisma)`
 *    directly, so the CLI child is owned by the main process).
 * The worker reports "no active execution" for a main-process execution and
 * vice-versa, so we MUST ask BOTH. Whichever owns it actually kills the spawned
 * CLI; the other no-ops. Asking only the worker was why a stopped auto-run kept
 * streaming agent output (the main-process CLI was never killed).
 *
 * Afterwards each stopped execution's worktree is swept for leftover
 * processes (task 1575), so a time-limit or operator stop leaves nothing
 * running there.
 *
 * @param executionIds - Execution IDs to stop. / 停止する実行ID
 * @param reason - Reason recorded on the cancelled executions. / キャンセル理由
 * @param sweep - Residue sweep, injectable for tests. / 残存の掃除
 * @returns IDs actually processed. / 実際に処理したID
 */
export async function stopExecutions(
  executionIds: number[],
  reason: string,
  sweep?: ResidueSweeper,
): Promise<number[]> {
  const phaseEndedAt = Date.now();
  const worktrees = await readStoppedWorktrees(prisma, executionIds);
  const agentWorkerManager = AgentWorkerManager.getInstance();
  const mainOrchestrator = AgentOrchestrator.getInstance(prisma);
  const done: number[] = [];
  const failures: unknown[] = [];
  for (const executionId of executionIds) {
    try {
      await prisma.agentExecution
        .update({
          where: { id: executionId },
          data: { status: 'canceling', errorMessage: reason },
        })
        .catch((err) => {
          failures.push(err);
          log.error({ err, executionId }, 'Stop intent persistence failed; still stopping process');
        });
      // Ask BOTH orchestrators — only the owner can taskkill the CLI handle.
      await agentWorkerManager.stopExecution(executionId).catch(() => false);
      await mainOrchestrator.stopExecution(executionId).catch(() => false);
      // Retain diagnostic output: cancellation must not erase evidence needed for recovery.
      await prisma.agentExecution.update({
        where: { id: executionId },
        data: { status: 'cancelled', completedAt: new Date(), errorMessage: reason },
      });
      done.push(executionId);
    } catch (err) {
      failures.push(err);
      log.error({ err, executionId }, '[stopTaskAgents] Failed to stop execution');
    }
  }

  try {
    await settleStoppedSessions(prisma, done);
  } catch (err) {
    failures.push(err);
    log.error({ err }, '[stopTaskAgents] Failed to settle stopped sessions');
  }
  await sweepStoppedWorktrees(worktrees, reason, phaseEndedAt, sweep);
  if (failures.length)
    throw new Error(`One or more execution stops could not be persisted (${failures.length})`);
  return done;
}
