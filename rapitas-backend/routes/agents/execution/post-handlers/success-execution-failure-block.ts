/**
 * success-execution-failure-block
 *
 * Handles a run reported successful whose output carries failure markers: reverts unauthorized
 * changes, blocks the task with its reason and fails the session. Not responsible for detecting
 * the markers or for the success path (success-execution-handler).
 */

import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { prisma } from '../../../../config/database';
import { createLogger } from '../../../../config/logger';
import { EXECUTION_FAILURE_MARKERS_CAUSE } from '../../../../services/workflow/blocked-write-causes';
import { blockWithReason } from '../shared/block-with-reason';
import { isIsolatedWorktree } from '../research/research-output-utils';
import type { detectExecutionFailures } from '../shared/execution-output-validator';

// Async git so the post-execution revert never blocks the single-threaded event
// loop. Synchronous execSync('git reset/clean', timeout 30s) here would freeze
// ALL HTTP requests (e.g. the UI's GET /tasks/:id) for up to 30s when a git op
// is slow/locked — the "Request timeout after 30001ms" the user saw.
const execAsync = promisify(exec);

const log = createLogger('routes:agent-execution:success-execution-handler');

/** Facts the success handler already established about the run. */
export interface FailureMarkerInput {
  taskId: number;
  sessionId: number;
  configId: number;
  executionDir: string;
  signals: ReturnType<typeof detectExecutionFailures>;
  completedPlanningPhase: boolean;
  alreadyCompleted: boolean;
  isCodexAgentRun: boolean;
}

/**
 * Block a run whose failure markers are not excused by a completed phase or a codex run.
 *
 * @param input - Run facts and detected markers / 実行の状況と検出した失敗
 * @returns True when the run was blocked and handling must stop / 打ち切るなら true
 */
export async function blockOnFailureMarkers(input: FailureMarkerInput): Promise<boolean> {
  const { taskId, sessionId, configId, executionDir, signals } = input;
  if (
    signals.length === 0 ||
    input.completedPlanningPhase ||
    input.alreadyCompleted ||
    input.isCodexAgentRun
  ) {
    return false;
  }
  const patterns = signals.map((s) => s.pattern).join(', ');
  log.error(
    {
      taskId,
      signals: signals.map((s) => s.pattern),
      firstExcerpt: signals[0]?.excerpt,
    },
    '[API] Execution reported success but verification output contains failure markers — marking session failed',
  );

  // NOTE: Revert is only appropriate when workflow enforcement was active
  // and the agent ignored it (no plan.md saved). For codex agents that run
  // without enforcement, the absence of plan.md is EXPECTED — codex's job
  // is to implement directly. Reverting in that case would discard
  // legitimate work the user wanted. Look up the agent type to decide.
  const agentConfig = await prisma.aIAgentConfig
    .findUnique({ where: { id: configId }, select: { agentType: true } })
    .catch(() => null);
  const isCodexAgent = agentConfig?.agentType === 'codex';
  const planFile = await prisma.workflowFile
    .findFirst({ where: { taskId, fileType: 'plan' }, select: { id: true } })
    .catch(() => null);
  // Revert ONLY when the workflow path was active (non-codex agent) and
  // plan.md is missing — otherwise the agent ignored the workflow and
  // shouldn't be allowed to commit unverified changes.
  if (!planFile && !isCodexAgent && !isIsolatedWorktree(executionDir)) {
    log.warn(
      { taskId, executionDir },
      '[API] Skipping hard reset — executionDir is the main checkout, not an isolated worktree (would clobber uncommitted work)',
    );
  } else if (!planFile && !isCodexAgent) {
    try {
      await execAsync('git reset --hard HEAD', { cwd: executionDir, timeout: 30000 });
      await execAsync('git clean -fd', { cwd: executionDir, timeout: 30000 });
      log.info(
        { taskId, executionDir },
        '[API] Reverted unauthorized agent changes (no plan.md + verification failed)',
      );
    } catch (revertErr) {
      log.warn(
        { err: revertErr, taskId },
        '[API] Failed to revert worktree after detecting failure markers',
      );
    }
  } else if (isCodexAgent) {
    log.info(
      { taskId },
      '[API] Skipping worktree revert: codex agent runs without workflow enforcement, diff is preserved for manual review',
    );
  }

  await blockWithReason({
    taskId,
    sessionId,
    cause: EXECUTION_FAILURE_MARKERS_CAUSE,
    reason: `実行は成功と報告されましたが、出力に失敗マーカーがあるため停止しました: ${patterns}`,
    phase: 'implement',
    source: 'success-execution-handler',
  });

  const revertNote = !planFile
    ? ' worktree の未承認変更は破棄しました。タスクを再実行すれば調査・計画フェーズからやり直します。'
    : '';
  await prisma.agentSession
    .update({
      where: { id: sessionId },
      data: {
        status: 'failed',
        completedAt: new Date(),
        errorMessage: `Verification failed: ${patterns}.${revertNote}`,
      },
    })
    .catch((e: unknown) =>
      log.error(
        { err: e },
        `[API] Failed to update session ${sessionId} to failed after detecting failure markers`,
      ),
    );
  return true;
}
