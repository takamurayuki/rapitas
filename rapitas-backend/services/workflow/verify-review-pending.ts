/**
 * verify-review-pending
 *
 * Tracks "審査中": a passing verify.md was saved, the task sits at
 * `in_progress`, and the independent diff review (jury) has not decided yet.
 * Owns the HTTP save reservation, the pending check shared by the runner, the
 * CLI epilogue and the criteria writer, and the waits on it. Not responsible
 * for running the review or for moving the task to `verify_done`
 * (verify-post-save-pipeline.ts does that once the review passed).
 *
 * NOTE: In-process memory, like verify-completion-inflight.ts — the save
 * handler, the runner and the epilogue run in the same process. A restart
 * drops the reservation; the task then sits at `in_progress` and the runner
 * re-dispatches the verifier, which never yields `verify_done` by itself.
 */
import { hasVerifyCompletionInFlight } from './verify-completion-inflight';
import { clearVerifyReviewDecided } from './verify-review-stage';

/** Workflow status a task holds while its saved verify.md is under review. */
export const VERIFY_REVIEW_STATUS = 'in_progress';

/**
 * haltReason of a review hold (review-hold-state.ts). Repeated here, like
 * task-criteria-write.ts does, so the dispatchers that read this gate do not
 * load the hold module (and its database binding) on every pass.
 */
const REVIEW_HOLD_HALT_REASON = 'awaiting_review_decision';

/** Longest the CLI epilogue waits for the HTTP review it would duplicate. */
export const HTTP_VERIFY_REVIEW_MAX_WAIT_MS = 30 * 60_000;

interface Reservation {
  settled: Promise<void>;
}

const reservations = new Map<number, Reservation>();

/**
 * Reserve the review of a verify.md save. The check and the registration run
 * with no await in between, so two saves of the same task cannot both pass.
 *
 * @param taskId - Task being saved / 保存対象のタスク
 * @returns A release function, or null when a review is already pending / 解放関数。審査中なら null
 */
export function reserveVerifyReview(taskId: number): (() => void) | null {
  if (reservations.has(taskId) || hasVerifyCompletionInFlight(taskId)) return null;
  let resolve: () => void = () => {};
  const entry: Reservation = { settled: new Promise<void>((r) => (resolve = r)) };
  reservations.set(taskId, entry);
  // A new verify.md is reviewed from the start; drop the last one's "review passed".
  clearVerifyReviewDecided(taskId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (reservations.get(taskId) === entry) reservations.delete(taskId);
    resolve();
  };
}

/**
 * Whether an HTTP verify.md save holds the review reservation.
 *
 * @param taskId - Task id / タスクID
 * @returns True while the save request is running / 保存処理の実行中なら true
 */
export function hasHttpVerifyReview(taskId: number): boolean {
  return reservations.has(taskId);
}

/**
 * Whether a saved verify.md of the task is still being reviewed — by the HTTP
 * save or by any registered post-verify automation (CLI epilogue included).
 *
 * @param taskId - Task id / タスクID
 * @returns True while under review / 審査中なら true
 */
export function isVerifyReviewPending(taskId: number): boolean {
  return reservations.has(taskId) || hasVerifyCompletionInFlight(taskId);
}

/**
 * Wait for the HTTP save's review to finish (the CLI epilogue calls this so it
 * never runs a second review / commit beside it).
 *
 * @param taskId - Task id / タスクID
 * @param maxWaitMs - Upper bound of the wait / 待ちの上限
 * @returns True when a reservation existed (and was waited on) / 予約があって待ったなら true
 */
export async function awaitHttpVerifyReview(
  taskId: number,
  maxWaitMs: number = HTTP_VERIFY_REVIEW_MAX_WAIT_MS,
): Promise<boolean> {
  const entry = reservations.get(taskId);
  if (!entry) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    entry.settled,
    new Promise<void>((r) => {
      timer = setTimeout(r, maxWaitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return true;
}

/**
 * Poll until no review of the task is pending.
 *
 * @param taskId - Task id / タスクID
 * @param maxWaitMs - Upper bound of the wait / 待ちの上限
 * @param signal - Stops the wait early / 中断シグナル
 * @param pollMs - Poll interval / 確認間隔
 * @returns True when the review settled, false on timeout or abort / 終わったら true
 */
export async function waitForVerifyReviewSettled(
  taskId: number,
  maxWaitMs: number,
  signal?: AbortSignal,
  pollMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (isVerifyReviewPending(taskId)) {
    if (signal?.aborted || Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return true;
}

/** What a dispatcher must do with a task found at `in_progress`. */
export type VerifyReviewGate = 'pending' | 'held' | null;

/**
 * Classify a task for the dispatchers: `pending` while its verify.md is under
 * review at `in_progress`, `held` while a review hold waits on a person
 * (at `in_progress` or, for older holds, `verify_done`), else null.
 *
 * @param taskId - Task id / タスクID
 * @returns The gate, or null when nothing blocks a dispatch / 判定（妨げが無ければ null）
 */
export async function readVerifyReviewGate(taskId: number): Promise<VerifyReviewGate> {
  const { prisma } = await import('../../config');
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true, haltReason: true },
  });
  if (!task) return null;
  if (task.workflowStatus === VERIFY_REVIEW_STATUS && isVerifyReviewPending(taskId)) {
    return 'pending';
  }
  if (
    task.haltReason === REVIEW_HOLD_HALT_REASON &&
    (task.workflowStatus === VERIFY_REVIEW_STATUS || task.workflowStatus === 'verify_done')
  ) {
    return 'held';
  }
  return null;
}

/** Clear every reservation (tests only). */
export function resetVerifyReviewReservations(): void {
  reservations.clear();
}
