/**
 * next-up-post-save
 *
 * Tells whether a picked task is in the work that follows a saved verify.md
 * (diff review, then commit, runtime checks and PR), judged from its latest
 * workflow transition. Read-only; the order of the wait reasons is decided in
 * next-up-wait-reason.ts.
 *
 * NOTE: 2026-12-07 task 1820 wrote no transition for 11 minutes of this work,
 * so its card said 「次に着手・理由不明」.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import {
  PUBLISH_OUTAGE_WAIT_CAUSE,
  RECORD_ONLY_TRANSITION_CAUSES,
} from '../workflow/record-only-causes';
import { toVerifyReviewDisplay } from '../workflow/verify-review-stage';
import type { NextUpWaitReason } from './next-up-wait-reason';

/** Written once the diff review has passed (HTTP save path). */
const REVIEW_ADMITTED_CAUSE = 'verify_review_admitted';

/** Latest-transition causes after which the post-save work is still running. */
const POST_SAVE_CAUSES: ReadonlySet<string> = new Set([
  'file_saved:verify',
  REVIEW_ADMITTED_CAUSE,
  'verifier_eligibility_deferred',
  'verifier_eligibility_settled',
]);

/** No next transition for longer than this means the post-save work is stuck. */
export const POST_SAVE_STUCK_MS = 30 * 60_000;

// NOTE: The outage wait is record-only elsewhere, but commit and PR do not move
// during it, so here it must end the post-save reading instead of being skipped.
const SKIPPED_CAUSES = RECORD_ONLY_TRANSITION_CAUSES.filter((c) => c !== PUBLISH_OUTAGE_WAIT_CAUSE);

/** The post-save work a task is in. */
export interface PostSaveState {
  /** Epoch ms of the transition the state was read from. */
  at: number;
  /** `pending` = diff review running, `checking` = review passed, final checks running. */
  reviewStage: 'pending' | 'checking';
}

/**
 * Read a task's latest transition as post-save work.
 *
 * @param taskId - Task id / タスクID
 * @param latest - Latest transition that is not skipped, or null / 最新の遷移
 * @returns The state, or null when the task is not in post-save work / 保存後の処理中でなければ null
 */
export function toPostSaveState(
  taskId: number,
  latest: { cause: string | null; createdAt: Date | string } | null,
): PostSaveState | null {
  if (!latest?.cause || !POST_SAVE_CAUSES.has(latest.cause)) return null;
  const passed =
    latest.cause === REVIEW_ADMITTED_CAUSE ||
    toVerifyReviewDisplay(taskId, 'pending') === 'checking';
  return {
    at: new Date(latest.createdAt).getTime(),
    reviewStage: passed ? 'checking' : 'pending',
  };
}

/**
 * Post-save state of each task. A task whose read fails is left out, so the
 * other wait reasons are still shown.
 *
 * @param prisma - Prisma client. / Prisma クライアント
 * @param taskIds - Picked tasks. / 選ばれているタスク
 * @returns State per task id in post-save work. / 保存後の処理中のタスクの状態
 */
export async function loadPostSaveStates(
  prisma: PrismaClient,
  taskIds: number[],
): Promise<Map<number, PostSaveState>> {
  const out = new Map<number, PostSaveState>();
  for (const taskId of taskIds) {
    try {
      const latest = await prisma.workflowTransition.findFirst({
        where: { taskId, NOT: { cause: { in: SKIPPED_CAUSES } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { cause: true, createdAt: true },
      });
      const state = toPostSaveState(taskId, latest);
      if (state) out.set(taskId, state);
    } catch {
      // Left out on failure: the card falls back to the other reasons.
    }
  }
  return out;
}

/**
 * The wait reason of a task in post-save work.
 *
 * @param state - Post-save state. / 保存後の処理の状態
 * @param now - Current epoch ms. / 現在時刻
 * @returns The reason; needs action once past {@link POST_SAVE_STUCK_MS}. / 待ちの理由
 */
export function postSaveReason(state: PostSaveState, now: number): NextUpWaitReason {
  return {
    kind: 'post_save',
    reviewStage: state.reviewStage,
    blockingTaskIds: [],
    since: new Date(state.at).toISOString(),
    needsAction: now - state.at > POST_SAVE_STUCK_MS,
  };
}
