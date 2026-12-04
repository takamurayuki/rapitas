/**
 * RestartHoldState
 *
 * In-memory record of why the active restart wait has not become a restart yet,
 * since when a merge or the UI has been holding it, and whether that wait still
 * stops dispatch. Reasons are written only by the boundary evaluation; the
 * start guards and the queue-stall detector read them. Keyed by the wait's start time,
 * so a replaced or ended wait never inherits old values (and nothing has to
 * clear it). Not persisted: a process restart ends the hold by itself.
 */
import { getRestartWaitStartedAt, isRestartWaitActive } from '../restart-wait';
import { withRestartGate } from '../restart-gate';
import { getLastUiRequestAt } from '../ui-activity-tracker';
import { resolveRestartUiHoldMaxMs, resolveRestartUiQuietMs } from './restart-timing-config';

/** Why the restart is held and for how long. */
export interface RestartHoldDescription {
  /** Last gate that held the restart, or 'not_evaluated' when none ran yet. */
  waitReason: string;
  /** ms since the restart wait began (dispatch may have been open for part of it). */
  restartWaitMs: number;
}

const MERGE_HOLD_REASON = 'auto-merge-in-progress';
const UI_HOLD_REASON = 'ui-active-deferred';

// Running work was seen, so the next merge hold is a new one. A momentary
// non-merging evaluation is deliberately absent: isMerging() flips every tick,
// and resetting on it would keep the ceiling out of reach.
const DRAINING_REASONS: ReadonlySet<string> = new Set([
  'active-executions',
  'running-executions',
  'aux-cli-children-alive',
]);

interface Hold {
  waitStartedAt: number;
  reason: string;
  mergeSinceAt: number | null;
  /** First UI deferral of this wait; never reset, so the release ceiling is reachable. */
  uiSinceAt: number | null;
}

let hold: Hold | null = null;
/** One entry per restart currently firing, so overlapping paths lift only their own. */
const seals = new Set<{ waitStartedAt: number }>();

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
  const previous = hold?.waitStartedAt === waitStartedAt ? hold : null;
  let mergeSinceAt = previous?.mergeSinceAt ?? null;
  if (reason === MERGE_HOLD_REASON) mergeSinceAt = mergeSinceAt ?? now;
  else if (DRAINING_REASONS.has(reason)) mergeSinceAt = null;
  const uiSinceAt = previous?.uiSinceAt ?? (reason === UI_HOLD_REASON ? now : null);
  hold = { waitStartedAt, reason, mergeSinceAt, uiSinceAt };
}

/**
 * Whether the active wait lets new work start because only UI use defers it:
 * a UI deferral was seen, the UI is still in use, the ceiling is not reached and
 * no restart is firing.
 *
 * @param now - Current time / 現在時刻
 * @returns True while dispatch is released / 解放中ならtrue
 */
export function isUiDispatchReleased(now: number): boolean {
  const waitStartedAt = activeWaitStartedAt(now);
  if (waitStartedAt === null || hold?.waitStartedAt !== waitStartedAt) return false;
  if (hold.uiSinceAt === null) return false;
  if ([...seals].some((seal) => seal.waitStartedAt === waitStartedAt)) return false;
  if (now - getLastUiRequestAt() >= resolveRestartUiQuietMs()) return false;
  return now - hold.uiSinceAt < resolveRestartUiHoldMaxMs();
}

/**
 * The question every new start asks: does a restart wait stop dispatch now?
 *
 * @param now - Current time / 現在時刻
 * @returns True when new work must not start / 新規開始してはいけないならtrue
 */
export function isDispatchHeldByRestartWait(now: number = Date.now()): boolean {
  return isRestartWaitActive(now) && !isUiDispatchReleased(now);
}

/**
 * Whether the active wait may still release dispatch for UI use. Deferrals in
 * this window are not counted, otherwise the forced restart would fire minutes
 * into the release.
 *
 * @param now - Current time / 現在時刻
 * @returns True inside a wait whose UI ceiling is not reached / 解放の枠内ならtrue
 */
export function isUiHoldOpen(now: number): boolean {
  const waitStartedAt = activeWaitStartedAt(now);
  if (waitStartedAt === null) return false;
  const uiSinceAt = hold?.waitStartedAt === waitStartedAt ? hold.uiSinceAt : null;
  return uiSinceAt === null || now - uiSinceAt < resolveRestartUiHoldMaxMs();
}

/**
 * Close the UI release while a restart fires, then wait for the start already
 * being registered, so nothing starts only to be cut off by the shutdown.
 * Must not be called from inside a restart-gate section.
 *
 * @param now - Current time / 現在時刻
 * @returns Lifts this seal; safe to call twice. Keep it when the restart fired / この封鎖の解除関数
 */
export async function sealUiRelease(now: number): Promise<() => void> {
  const waitStartedAt = activeWaitStartedAt(now);
  if (waitStartedAt === null) return () => {};
  const seal = { waitStartedAt };
  seals.add(seal);
  await withRestartGate(async () => {});
  return () => {
    seals.delete(seal);
  };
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
 * @returns Reason and elapsed time, or null when no wait stops dispatch / 待ちの理由と経過時間
 */
export function describeRestartHold(now: number): RestartHoldDescription | null {
  const waitStartedAt = activeWaitStartedAt(now);
  if (waitStartedAt === null || isUiDispatchReleased(now)) return null;
  return {
    waitReason: hold?.waitStartedAt === waitStartedAt ? hold.reason : 'not_evaluated',
    restartWaitMs: now - waitStartedAt,
  };
}
