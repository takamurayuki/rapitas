/**
 * RestartHoldState
 *
 * In-memory record of why the active restart wait has not become a restart yet,
 * and since when a merge has been holding it. Written only by the boundary
 * evaluation; the queue-stall detector reads it. Keyed by the wait's start time,
 * so a replaced or ended wait never inherits old values (and nothing has to
 * clear it). Not persisted: a process restart ends the hold by itself.
 */
import { getRestartWaitStartedAt } from '../restart-wait';

/** Why the queue is held and for how long. */
export interface RestartHoldDescription {
  /** Last gate that held the restart, or 'not_evaluated' when none ran yet. */
  waitReason: string;
  /** ms since the restart wait began (= how long dispatch has been stopped). */
  restartWaitMs: number;
}

const MERGE_HOLD_REASON = 'auto-merge-in-progress';

// Running work was seen, so the next merge hold is a new one. A momentary
// non-merging evaluation is deliberately absent: isMerging() flips every tick,
// and resetting on it would keep the ceiling out of reach.
const DRAINING_REASONS: ReadonlySet<string> = new Set([
  'active-executions',
  'running-executions',
  'aux-cli-children-alive',
]);

let hold: { waitStartedAt: number; reason: string; mergeSinceAt: number | null } | null = null;

/** The start of the wait in force at `now`, ignoring one that has not begun yet. */
function activeWaitStartedAt(now: number): number | null {
  const startedAt = getRestartWaitStartedAt(now);
  return startedAt !== null && startedAt <= now ? startedAt : null;
}

/**
 * Record why a boundary evaluation did not restart. No-op outside a restart wait.
 *
 * @param reason - Gate that held the restart / 見送り理由
 * @param now - Evaluation time / 評価時刻
 */
export function noteRestartHold(reason: string, now: number): void {
  const waitStartedAt = activeWaitStartedAt(now);
  if (waitStartedAt === null) return;
  const previous = hold?.waitStartedAt === waitStartedAt ? hold.mergeSinceAt : null;
  let mergeSinceAt = previous;
  if (reason === MERGE_HOLD_REASON) mergeSinceAt = previous ?? now;
  else if (DRAINING_REASONS.has(reason)) mergeSinceAt = null;
  hold = { waitStartedAt, reason, mergeSinceAt };
}

/**
 * How long a merge has been holding the active wait.
 *
 * @param now - Current time / 現在時刻
 * @returns Held ms, 0 when there is no wait or no merge hold / 見送り経過時間
 */
export function getMergeHeldMs(now: number): number {
  const waitStartedAt = activeWaitStartedAt(now);
  if (waitStartedAt === null || hold?.waitStartedAt !== waitStartedAt) return 0;
  return hold.mergeSinceAt === null ? 0 : now - hold.mergeSinceAt;
}

/**
 * Describe the restart wait currently stopping dispatch.
 *
 * @param now - Current time / 現在時刻
 * @returns Reason and elapsed time, or null when no wait is in force / 待ちの理由と経過時間
 */
export function describeRestartHold(now: number): RestartHoldDescription | null {
  const waitStartedAt = activeWaitStartedAt(now);
  if (waitStartedAt === null) return null;
  return {
    waitReason: hold?.waitStartedAt === waitStartedAt ? hold.reason : 'not_evaluated',
    restartWaitMs: now - waitStartedAt,
  };
}
