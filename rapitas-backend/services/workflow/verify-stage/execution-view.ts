/**
 * Verify stage execution view
 *
 * What the execution-status response adds for a verifier run: its stage rows,
 * whether the post-verify work is still going and whether the run may be called
 * 完了. Not responsible for the execution's own status.
 */
import { hasTrackedPublication } from '../publish/publication-activity';
import { isVerifyReviewPending } from '../verify-review-pending';
import { judgeVerifyCompletion } from './completion-verdict';
import { hasVerifyStageWork } from './stage-recorder';
import { readRunStages } from './stage-query';
import type { VerifyCompletion, VerifyStageRow } from './stage-types';

const VERIFIER_MODE = 'workflow-verifier';

export interface ExecutionVerifyView {
  /** Work for the latest run is still going. */
  pending: boolean;
  stages: VerifyStageRow[];
  /** Null for other roles. */
  completion: VerifyCompletion | null;
}

interface Run {
  executionId: number | null;
  status: string | null;
  isVerifier: boolean;
  isLatest: boolean;
}

/** An older run asked for by id; one that is not this task's verifier proves nothing. */
async function olderRun(taskId: number, executionId: number): Promise<Run> {
  const { prisma } = await import('../../../config');
  const row = await prisma.agentExecution
    .findUnique({
      where: { id: executionId },
      select: {
        status: true,
        session: { select: { mode: true, config: { select: { taskId: true } } } },
      },
    })
    .catch(() => null);
  const ours = row?.session.config.taskId === taskId && row.session.mode === VERIFIER_MODE;
  return {
    executionId: ours ? executionId : null,
    status: ours ? row.status : null,
    isVerifier: true,
    isLatest: false,
  };
}

/**
 * @param taskId - Task id / タスクID
 * @param latest - The latest session's role and own execution (not a subtask's) / 最新の実行
 * @param requestedId - Execution asked for instead of the latest / 指定された実行
 * @returns Pending flag, stages and verdict / 処理中・段・判定
 */
export async function readExecutionVerifyView(
  taskId: number,
  latest: { mode: string | null; executionId?: number; status?: string },
  requestedId?: number,
): Promise<ExecutionVerifyView> {
  const run: Run =
    requestedId !== undefined && requestedId !== latest.executionId
      ? await olderRun(taskId, requestedId)
      : {
          executionId: latest.executionId ?? null,
          status: latest.status ?? null,
          isVerifier: latest.mode === VERIFIER_MODE,
          isLatest: true,
        };
  if (!run.isVerifier) return { pending: false, stages: [], completion: null };
  // Read the flag BEFORE the rows: the task stays busy until a record is written,
  // so "not pending" is never paired with a missing one. Only the latest run can
  // still have work going.
  const pending =
    run.isLatest &&
    (hasVerifyStageWork(taskId) || isVerifyReviewPending(taskId) || hasTrackedPublication(taskId));
  const read = await readRunStages(taskId, run.executionId).catch(() => null);
  return {
    pending,
    stages: read?.rows ?? [],
    completion: judgeVerifyCompletion({
      executionId: run.executionId,
      executionStatus: run.status,
      live: pending,
      records: read?.records ?? null,
    }),
  };
}
