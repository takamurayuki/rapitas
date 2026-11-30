/**
 * post-execution-review-blocks
 *
 * The checks that stop the post-execution pipeline before verification: an empty diff and the
 * plan gate. Blocks the task with its reason and fails the session; not responsible for review,
 * commit or PR (post-execution-review).
 */
import { prisma } from '../../../../config/database';
import { createLogger } from '../../../../config/logger';
import {
  EXECUTION_EMPTY_DIFF_CAUSE,
  EXECUTION_MISSING_PLAN_CAUSE,
  EXECUTION_PLAN_UNAPPROVED_CAUSE,
} from '../../../../services/workflow/blocked-write-causes';
import { blockWithReason } from '../shared/block-with-reason';
import { execAsync } from './post-execution-review-helpers';

const log = createLogger('routes:post-execution-review');

const SOURCE = 'post-execution-review';

/** Block the task for this run and mark the session failed. */
async function blockAndFailSession(
  taskId: number,
  sessionId: number,
  cause: string,
  reason: string,
  errorMessage: string,
): Promise<void> {
  await blockWithReason({ taskId, sessionId, cause, reason, phase: 'implement', source: SOURCE });
  await prisma.agentSession
    .update({
      where: { id: sessionId },
      data: { status: 'failed', completedAt: new Date(), errorMessage },
    })
    .catch((err) => log.warn({ err, sessionId }, 'Failed to update session to failed'));
}

/**
 * Settle a run that produced no diff: a saved planning phase is kept, anything else is blocked.
 *
 * @param taskId - Task of the run / 対象タスク
 * @param sessionId - Session of the run / 対象セッション
 */
export async function handleEmptyDiff(taskId: number, sessionId: number): Promise<void> {
  // NOTE: Workflow files (research.md / plan.md / verify.md) are stored
  // OUTSIDE the worktree at `~/.rapitas/workflows/...` so their creation does
  // NOT show up in `git diff`. If the agent followed the workflow correctly
  // (saved research/plan via the workflow API and then exited without code
  // changes), `task.workflowStatus` will have transitioned to a planning
  // state. Treat that as a successful planning phase — NOT a blocked failure.
  const taskState = await prisma.task
    .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
    .catch(() => null);
  const planningStatuses = new Set(['research_done', 'plan_created', 'plan_approved']);
  if (taskState?.workflowStatus && planningStatuses.has(taskState.workflowStatus)) {
    log.info(
      { taskId, sessionId, workflowStatus: taskState.workflowStatus },
      'Agent completed planning phase (research/plan saved). Awaiting user approval before implementation.',
    );
    await prisma.task
      // Canonical task.status is hyphenated 'in-progress' (see StatusConfig);
      // the underscore form is the separate workflowStatus value.
      .update({ where: { id: taskId }, data: { status: 'in-progress' } })
      .catch((err) => log.warn({ err, taskId }, 'Failed to update task status'));
    // Worktree is preserved so the next execution (after user approves the
    // plan in the UI) can pick up where this one left off.
    return;
  }

  // NOTE: Empty diff with no planning artifacts almost always means the agent
  // gave up mid-task without making any change (CLI crashed, vitest EPERM,
  // agent hallucinated completion, ignored the workflow instruction, etc.).
  // DO NOT silently mark the task as done — surface it to the user as
  // `blocked` so they can inspect the worktree and re-run.
  log.warn(
    { taskId, sessionId, workflowStatus: taskState?.workflowStatus ?? null },
    'Agent reported success but produced no diff and no planning artifacts — marking task as blocked',
  );
  await blockAndFailSession(
    taskId,
    sessionId,
    EXECUTION_EMPTY_DIFF_CAUSE,
    '実行は成功と報告されましたが、ファイルの変更も計画の成果物もないため停止しました。',
    'Agent finished but produced no file changes and no workflow artifacts (research.md/plan.md). Possible causes: verification command crashed, agent ignored the workflow instruction, or hallucinated completion. Worktree preserved for inspection.',
  );
  // NOTE: Worktree intentionally preserved (not cleaned up) so the user can
  // inspect what the agent did/did not do. The worktree-cleanup-scheduler
  // will eventually remove it after the configured retention window.
}

/** The run being gated. */
export interface PlanGateInput {
  taskId: number;
  sessionId: number;
  executionDir: string;
  diffSize: number;
}

/**
 * Stop a run whose changes are not covered by an approved plan.
 *
 * @param input - Run being gated / 判定する実行
 * @returns True when the task was held and the pipeline must stop / 打ち切るなら true
 */
export async function enforcePlanGate(input: PlanGateInput): Promise<boolean> {
  const { taskId, sessionId, executionDir, diffSize } = input;
  // NOTE: If the agent produced code changes but did NOT save a plan.md via
  // the workflow API, the agent ignored the workflow instructions entirely
  // (codex CLI is known to do this — it's optimized for "implement now" and
  // does not respect "save plan and stop" instructions). Revert the worktree
  // to discard the unauthorized changes and block the task so the user is
  // forced to re-run the planning phase.
  // EXCEPTION: codex agents run without workflow enforcement, so missing
  // plan.md is expected for them. Skip the revert for codex sessions.
  const taskWithStatus = await prisma.task
    .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
    .catch(() => null);
  const status = taskWithStatus?.workflowStatus;
  const planFile = await prisma.workflowFile
    .findFirst({ where: { taskId, fileType: 'plan' }, select: { id: true } })
    .catch(() => null);
  const planExists = !!planFile;

  // Look up the agent type via session → execution → agentConfig chain.
  const execution = await prisma.agentExecution
    .findFirst({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
      select: { agentConfig: { select: { agentType: true } } },
    })
    .catch(() => null);
  const reviewIsCodexAgent = execution?.agentConfig?.agentType === 'codex';

  if (!planExists && !reviewIsCodexAgent) {
    log.error(
      { taskId, sessionId, workflowStatus: status, diffSize },
      'Agent produced code changes WITHOUT saving plan.md — workflow violated. Reverting worktree and blocking task.',
    );
    // Discard the agent's unauthorized changes so the user has a clean slate
    // to retry from. The branch + worktree are preserved (just the working
    // tree is reset to HEAD).
    try {
      await execAsync('git reset --hard HEAD', { cwd: executionDir, timeout: 30000 });
      await execAsync('git clean -fd', { cwd: executionDir, timeout: 30000 });
      log.info({ taskId, executionDir }, 'Reverted unauthorized agent changes');
    } catch (revertErr) {
      log.warn(
        { err: revertErr, taskId },
        'Failed to revert worktree (proceeding to mark blocked)',
      );
    }
    await blockAndFailSession(
      taskId,
      sessionId,
      EXECUTION_MISSING_PLAN_CAUSE,
      'plan.md を保存せずにコードが変更されたため停止しました。',
      'ワークフロー違反: エージェントが plan.md を保存せずに直接コードを変更しました (codex CLI は「計画して停止」指示を無視する傾向があります)。worktree の未承認変更は破棄しました。タスクを再実行すれば調査・計画フェーズからやり直します。',
    );
    return true;
  }

  // NOTE: plan.md exists but isn't approved yet — agent jumped ahead from
  // planning to implementation in a single run. Preserve the diff (it might
  // be salvageable) but block the commit/PR until user approves the plan.
  if (status === 'plan_created') {
    log.warn(
      { taskId, sessionId, workflowStatus: status },
      'Agent produced code changes but plan.md is not yet approved — blocking commit/PR until user approves the plan',
    );
    await blockAndFailSession(
      taskId,
      sessionId,
      EXECUTION_PLAN_UNAPPROVED_CAUSE,
      'plan.md の承認前に実装されたため停止しました。',
      'Agent implemented before the user approved plan.md. Worktree changes preserved for review. Approve the plan in the UI and re-run, or discard the worktree.',
    );
    return true;
  }
  return false;
}
