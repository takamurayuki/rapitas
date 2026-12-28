/**
 * verify-delivery
 *
 * The one table the UI reads to word what a task does AFTER its diff review
 * passed (PR being prepared, CI wait, done...). Badges, the flow strip and the
 * run-log header all take their words from here. Not responsible for deciding
 * the state: the backend does (verify-stage/post-verify-state.ts, delivery-table.ts).
 *
 * NOTE: The states mirror POST_VERIFY_STATES in the backend; a test compares them.
 */
import type { VerifyReviewState } from '@/components/workflow/viewer/verify-review';
import type { CardStage } from '@/types/verify-stage.types';

export const POST_VERIFY_STATES = [
  'pr_preparing',
  'ci_waiting',
  'committing',
  'pr_created_manual_merge',
  'done',
  'done_manual_commit',
  'auto_merge_stopped',
] as const;
export type PostVerifyState = (typeof POST_VERIFY_STATES)[number];

/** The shape the backend sends: `{ state, running }` (a bare state string is read too). */
export type PostVerifyPayload = { state: string; running?: boolean } | string | null;

/** Used when nothing says more: the coarse word that is never empty. */
export const DEFAULT_POST_VERIFY: PostVerifyState = 'pr_preparing';

/** Per state: whether the UI draws a "working" mark (mirrors POST_VERIFY_RUNNING). */
export const POST_VERIFY_TABLE: Record<PostVerifyState, { running: boolean }> = {
  pr_preparing: { running: true },
  ci_waiting: { running: true },
  committing: { running: true },
  pr_created_manual_merge: { running: false },
  done: { running: false },
  done_manual_commit: { running: false },
  auto_merge_stopped: { running: false },
};

/** A stopped merge is neutral: amber is only for waits the user causes. */
export const MERGE_STOPPED_TONE = {
  outline: 'border-zinc-400 dark:border-zinc-500 text-zinc-700 dark:text-zinc-300',
  pill: 'bg-zinc-100 dark:bg-zinc-800 border-zinc-400 dark:border-zinc-500 text-zinc-700 dark:text-zinc-300',
};

/**
 * @param value - `postVerify` from a response / 応答の値
 * @returns Whether it is a known state / 既知の状態か
 */
export function isPostVerifyState(value: unknown): value is PostVerifyState {
  return (POST_VERIFY_STATES as readonly unknown[]).includes(value);
}

/**
 * Reads the backend's `postVerify`, which is `{ state, running }` (a bare state
 * string is accepted too). Anything else is not a state.
 *
 * @param value - `postVerify` from a response, any shape / 応答の値
 * @returns The state, or null when it is absent or unknown / 状態。無い・未知ならnull
 */
export function readPostVerify(value: unknown): PostVerifyState | null {
  const raw =
    typeof value === 'object' && value !== null ? (value as { state?: unknown }).state : value;
  return isPostVerifyState(raw) ? raw : null;
}

/**
 * The state to word, from whatever the response carried. Never empty once the
 * diff review has passed: a missing or unreadable record falls back to the
 * coarse default instead of a blank badge.
 *
 * @param postVerify - Backend value, any shape / backendの値
 * @param review - Review state of the same response / 同じ応答の審査状態
 * @param cardStage - Card publication stage, when the response has one / カードの段階
 * @param awaitingCi - Whether the task is parked for CI / CI待ちか
 * @returns The state, or null while the diff review has not passed / 差分レビュー前はnull
 */
export function resolvePostVerify(
  postVerify: unknown,
  review?: VerifyReviewState | null,
  cardStage?: CardStage | null,
  awaitingCi?: boolean,
): PostVerifyState | null {
  const read = readPostVerify(postVerify);
  if (read) return read;
  if (awaitingCi) return 'ci_waiting';
  if (cardStage) return DEFAULT_POST_VERIFY;
  if (review === 'checking' || review === 'syncing' || review === 'publishing') {
    return DEFAULT_POST_VERIFY;
  }
  return null;
}

/** Everything the display decision reads; all optional because responses lose fields. */
export interface PostVerifyDisplayInput {
  postVerify?: unknown;
  review?: VerifyReviewState | null;
  cardStage?: CardStage | null;
  awaitingCi?: boolean;
  workflowStatus?: string | null;
  /** The task's own status (done / cancelled / blocked / failed are not "preparing"). */
  taskStatus?: string | null;
  /** A stopped / held post-verify step is shown by its own notice; it wins. */
  hasStop?: boolean;
}

/**
 * The one decision behind every post-verify word (badges, strip, header). Order:
 * a valid postVerify, then CI wait / card stage / a later review state, then the
 * last resort: a passed verification (`verify_done`) that nothing else describes
 * is still preparing the PR, so a progressing task never shows no word.
 *
 * @param input - Whatever the response carried / 応答の内容
 * @returns The state to word, or null to keep the ordinary display / 語にする状態。無ければnull
 */
export function resolvePostVerifyDisplay(input: PostVerifyDisplayInput): PostVerifyState | null {
  const read = resolvePostVerify(input.postVerify, input.review, input.cardStage, input.awaitingCi);
  if (read) return read;
  const ended = ['done', 'cancelled', 'blocked', 'failed'].includes(input.taskStatus ?? '');
  if (
    input.workflowStatus === 'verify_done' &&
    !ended &&
    !input.hasStop &&
    input.review !== 'pending' &&
    input.review !== 'held'
  ) {
    return DEFAULT_POST_VERIFY;
  }
  return null;
}

/**
 * @param state - A post-verify state / 検証後の状態
 * @returns Translation key (namespace autoRun) of its label / 文言キー
 */
export function postVerifyLabelKey(state: PostVerifyState): string {
  return `postVerify.${state}`;
}

/**
 * @param state - A post-verify state / 検証後の状態
 * @returns Translation key (namespace autoRun) of its tooltip / ツールチップのキー
 */
export function postVerifyTooltipKey(state: PostVerifyState): string {
  return `postVerify.${state}Tooltip`;
}
