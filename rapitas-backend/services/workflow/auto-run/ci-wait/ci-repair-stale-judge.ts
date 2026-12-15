/**
 * ci-repair-stale-judge
 *
 * Pure decision of whether a CI repair reservation that gave its slot back still
 * has work to do (task 1877): the PR may have been merged, or gained a head whose
 * checks pass, while it waited. Not responsible for reading or writing anything
 * (ci-repair-stale-reservation.ts) or for closing a round (ci-repair-round/settle.ts).
 */
import type { PrCheck } from '../../auto-merge-checks';
import type { CiRepairRoundRecord } from '../../ci-repair-round/round-state';
import { judgeChecks, type SettleGates } from '../../ci-repair-round/settle-judge';

/**
 * `proceed` runs the repair; `wait` cannot tell yet; `try_settle` asks the round's own
 * closing conditions; `merged` and `head_changed` go to a person; `round_closed` only
 * drops the queue item.
 */
export type StaleVerdict =
  | 'proceed'
  | 'wait'
  | 'try_settle'
  | 'merged'
  | 'head_changed'
  | 'round_closed';

/** What the DB says. */
export interface StaleRecords {
  prNumber: number | null;
  /** State of the task's linked PR row, lower case; null when there is no row. */
  dbPrState: string | null;
  /** Null when the round's records could not be read. */
  round: CiRepairRoundRecord | null;
  /** True for an admission item, false for a continuation. */
  isAdmission: boolean;
  workflowStatus: string | null;
}

/** What GitHub says; null always means "could not be read". */
export interface StaleLive {
  prState: string | null;
  head: string | null;
  headAfterChecks: string | null;
  checks: PrCheck[] | null;
  gates: SettleGates | null;
  failedChecks: string[];
  failedHeadSha: string | null;
  /** Head the current round itself pushed. */
  pushedSha: string | null;
}

/**
 * The rows of the decision that need no GitHub read.
 *
 * @param r - DB facts / DB の事実
 * @returns The verdict, or null when GitHub must be read / GitHub を読む必要があれば null
 */
export function judgeStaleRecords(r: StaleRecords): StaleVerdict | null {
  if (r.prNumber == null) return 'proceed';
  // Before the round and the task state: nothing is left to repair on a merged PR.
  if (r.dbPrState === 'merged') return 'merged';
  if (!r.round) return 'wait';
  if (!r.round.inRound) {
    return r.isAdmission || r.workflowStatus === 'verify_done' ? 'round_closed' : 'proceed';
  }
  if (r.dbPrState === 'closed') return 'proceed';
  return null;
}

/**
 * The rows of the decision read from the live PR.
 *
 * @param l - Live facts / PR の現在値
 * @returns The verdict / 判定
 */
export function judgeStaleLive(l: StaleLive): StaleVerdict {
  if (!l.prState) return 'wait';
  if (l.prState === 'merged') return 'merged';
  if (l.prState === 'closed') return 'proceed';
  if (!l.head) return 'wait';
  // The head the repair was opened for, or its own fix: the repair still applies.
  if (l.head === l.failedHeadSha || l.head === l.pushedSha) return 'proceed';
  if (l.head !== l.headAfterChecks || !l.checks || !l.gates) return 'wait';
  if (!('reason' in judgeChecks(l.checks, l.gates, l.failedChecks))) return 'try_settle';
  const gated = new Set([...l.gates.required, ...l.gates.conditional, 'CodeQL']);
  const red = l.checks.some(
    (c) => gated.has(c.name) && (c.bucket === 'fail' || c.bucket === 'cancel'),
  );
  return red ? 'proceed' : 'wait';
}

/** Settle refusals that a later read can overturn. */
const TRANSIENT_REFUSALS = new Set([
  'head_moved_during_read',
  'records_changed',
  'task_changed',
  'queue_changed',
  'write_failed',
  'agent_active',
  'target_unresolved',
  'round_already_closed',
]);

/**
 * Classify why a green head's round could not be closed automatically.
 *
 * @param reason - Reason returned by settleOne / settleOne の理由
 * @returns `wait` for a transient reason, else `head_changed` / 一時的なら wait
 */
export function classifySettleRefusal(reason: string): 'wait' | 'head_changed' {
  return TRANSIENT_REFUSALS.has(reason) || reason.endsWith('_unreadable') ? 'wait' : 'head_changed';
}
