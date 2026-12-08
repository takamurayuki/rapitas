/**
 * Verify stage execution view
 *
 * What the execution-status response adds for a verifier run: its stage rows and
 * whether the post-verify work is still going. Not responsible for the
 * execution's own status.
 */
import { hasTrackedPublication } from '../publish/publication-activity';
import { isVerifyReviewPending } from '../verify-review-pending';
import { hasVerifyStageWork } from './stage-recorder';
import { listVerifyStages } from './stage-query';
import type { VerifyStageRow } from './stage-types';

const VERIFIER_MODE = 'workflow-verifier';

/**
 * @param taskId - Task id / タスクID
 * @param session - The latest agent session / 最新のセッション
 * @returns Pending flag and the session's stages (none for other roles) / 処理中と段の一覧
 */
export async function readExecutionVerifyView(
  taskId: number,
  session: { mode: string | null; createdAt: Date },
): Promise<{ pending: boolean; stages: VerifyStageRow[] }> {
  if (session.mode !== VERIFIER_MODE) return { pending: false, stages: [] };
  // Read the flag BEFORE the rows: the task stays busy until a stage's finish is
  // written, so "not pending" is never paired with a missing finish.
  const pending =
    hasVerifyStageWork(taskId) || isVerifyReviewPending(taskId) || hasTrackedPublication(taskId);
  const stages = await listVerifyStages(taskId, session.createdAt).catch(() => []);
  return { pending, stages };
}
