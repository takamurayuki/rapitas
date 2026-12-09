/**
 * ci-repair-round-state
 *
 * Derives, from a task's transition log, whether a CI-repair round is open, which
 * checks failed and what the round waits for. Mirrors the server's
 * `deriveCiRepairRound` / `latestFailedChecks` (round-state.ts) and the close route's
 * acceptance rule; the server stays the final judge. Not responsible for fetching.
 */

/** One row of `GET /workflow/tasks/:id/transitions` (metadata is parsed JSON or a JSON string). */
export interface RoundTransition {
  id?: number;
  cause: string | null;
  createdAt: string;
  metadata?: unknown;
}

/** What an open round waits on, limited to what the existing responses show. */
export type RoundWait =
  | { kind: 'parked'; repairTaskId: number | null }
  | { kind: 'stale'; cause: string }
  | { kind: 'publishFailed'; outcome: string | null };

/** An open round as the screen shows it. */
export interface OpenRound {
  /** Identifies this round (its `ci_repair` row), so a closed one is not mistaken for a later one. */
  key: string;
  failedChecks: string[];
  waits: RoundWait[];
}

const REPAIR_CAUSE = 'ci_repair';
const MERGE_HOLD_CAUSE = 'verify_awaiting_required_merge';
const PUBLISH_FAILED_CAUSE = 'ci_repair_publish_failed';
const PUBLISH_CAUSES: ReadonlySet<string> = new Set([
  'ci_repair_fix_pushed',
  'ci_repair_no_diff',
  PUBLISH_FAILED_CAUSE,
]);
const STALE_CAUSES: ReadonlySet<string> = new Set([
  'ci_repair_stale_pr_merged',
  'ci_repair_stale_head_changed',
  'ci_repair_stale_unconfirmed',
]);
/** Task statuses the close route accepts (ci-repair-close.routes.ts CLOSABLE_STATUSES). */
const CLOSABLE_STATUSES: ReadonlySet<string> = new Set(['in-progress', 'in_progress', 'blocked']);

interface TimedRow {
  row: RoundTransition;
  at: number;
}

function metaOf(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * Whether the close route would accept a task in this state.
 *
 * @param status - Task status / タスクの状態
 * @param workflowStatus - Task workflow status / ワークフローの状態
 * @returns True when the route does not answer status_ineligible / 窓口が受理する状態か
 */
export function isCloseAccepted(
  status: string | null | undefined,
  workflowStatus: string | null | undefined,
): boolean {
  return !!status && CLOSABLE_STATUSES.has(status) && workflowStatus !== 'completed';
}

/**
 * Derive the open round from transition rows.
 *
 * Open means the newest `ci_repair` is strictly newer than the newest merge hold
 * (equal time reads as closed, ids are not compared). Failed checks come from the
 * newest `ci_repair`, ties broken by the larger id. Rows with an unreadable
 * `createdAt` are ignored.
 *
 * @param rows - Transition rows in any order / 遷移行（順不同）
 * @returns The open round, or null when none is open / 開いている回、無ければ null
 */
export function deriveOpenRound(
  rows: readonly RoundTransition[] | null | undefined,
): OpenRound | null {
  const timed: TimedRow[] = [];
  for (const row of rows ?? []) {
    const at = Date.parse(row.createdAt);
    if (Number.isFinite(at)) timed.push({ row, at });
  }
  const repairs = timed
    .filter((r) => r.row.cause === REPAIR_CAUSE)
    .sort((a, b) => b.at - a.at || (b.row.id ?? 0) - (a.row.id ?? 0));
  const repair = repairs[0];
  if (!repair) return null;
  const hold = timed.filter((r) => r.row.cause === MERGE_HOLD_CAUSE).sort((a, b) => b.at - a.at)[0];
  if (hold && repair.at <= hold.at) return null;

  const failed = metaOf(repair.row.metadata).failedChecks;
  const failedChecks = Array.isArray(failed)
    ? failed.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];

  const after = timed
    .filter((r) => r.at >= repair.at)
    .sort((a, b) => b.at - a.at || (b.row.id ?? 0) - (a.row.id ?? 0));
  const waits: RoundWait[] = [];
  const stale = after.find((r) => r.row.cause && STALE_CAUSES.has(r.row.cause));
  if (stale?.row.cause) waits.push({ kind: 'stale', cause: stale.row.cause });
  // Only the newest publication result counts: a later fix_pushed / no_diff supersedes a failure.
  const publish = after.find((r) => r.row.cause && PUBLISH_CAUSES.has(r.row.cause));
  if (publish?.row.cause === PUBLISH_FAILED_CAUSE) {
    const outcome = metaOf(publish.row.metadata).outcome;
    waits.push({
      kind: 'publishFailed',
      outcome: typeof outcome === 'string' && outcome ? outcome : null,
    });
  }
  return { key: `${repair.row.id ?? ''}@${repair.row.createdAt}`, failedChecks, waits };
}

const KNOWN_ERRORS: ReadonlySet<string> = new Set([
  'not_found',
  'not_in_round',
  'status_ineligible',
  'task_changed',
  'queue_changed',
  'round_unreadable',
  'write_failed',
]);

/**
 * Message key for a refusal of the close route; 403 and 400 carry prose, not a code.
 *
 * @param status - HTTP status of the reply / 応答の HTTP ステータス
 * @param code - The reply's `error` value / 応答の error
 * @returns Key under `workflow.ciRepairClose.error` / 文言のキー
 */
export function closeErrorKey(status: number, code: unknown): string {
  if (status === 403) return 'forbidden';
  if (status === 400) return 'invalidReason';
  return typeof code === 'string' && KNOWN_ERRORS.has(code) ? code : 'unknown';
}
