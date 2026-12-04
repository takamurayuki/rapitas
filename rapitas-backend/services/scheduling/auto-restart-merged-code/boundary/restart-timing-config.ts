/**
 * RestartTimingConfig
 *
 * Timing constants of the merged-code restart and the env overrides that tune
 * them. Not responsible for any restart decision (see ../boundary-policy.ts).
 */

/**
 * How long merged code may sit unactivated before auto-run stops starting new
 * work so the system can reach a quiet moment. 30 min — about one agent phase:
 * long enough that ordinary task boundaries (the usual activation point) get
 * their chance first, short enough that two themes alternating forever cannot
 * leave merges queued for hours (2026-11-26: five merges over 2h20m).
 */
export const RESTART_WAIT_AFTER_MS = 30 * 60 * 1000;

/**
 * Hard ceiling on one restart wait. 6 h — a backstop so a wait that can never
 * resolve (restart refused by a dirty tree, say) cannot stop dispatch forever.
 */
export const RESTART_WAIT_MAX_MS = 6 * 60 * 60 * 1000;

/** How often a restart wait re-checks whether the running work has drained. */
export const RESTART_WAIT_POLL_MS = 30 * 1000;

/**
 * Default floor between two automatic restarts, shared by all three paths
 * (dev-restart-on-dry, boundary restart, poller). 60 min — each restart stops
 * the backend for 36-63 s, and 2026-11-25 saw ten of them in one day; merges
 * that land inside the window are picked up together by the next restart.
 * POST /deploy/now is never held by this floor.
 */
export const DEFAULT_AUTO_RESTART_MIN_INTERVAL_MS = 60 * 60 * 1000;
// 3 min — how recently a UI request must have arrived to count as "in use".
const DEFAULT_UI_QUIET_MS = 3 * 60 * 1000;
// 5 — deferral ceiling before the restart fires despite UI activity.
const DEFAULT_MAX_DEFERRALS = 5;
// 15 min — a modest fetch cadence; the fetch is a small network call but the
// poller runs forever, so keep it slower than the 5s-class pollers.
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
// 2 polls — roughly half an hour at the default cadence.
const DEFAULT_IDLE_BOUNDARY_POLLS = 2;
// 5 min — past the 3 min queue-stall threshold, so the stall is recorded first.
const DEFAULT_MERGE_HOLD_MAX_MS = 5 * 60 * 1000;
// 30 min — same yardstick as RESTART_WAIT_AFTER_MS: one agent phase may go to the UI user.
const DEFAULT_UI_HOLD_MAX_MS = 30 * 60 * 1000;

/** Parse a positive-integer env var, falling back on absent/invalid values. */
function resolvePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * How often the poller looks for merged code.
 *
 * @returns Interval in ms (RAPITAS_AUTO_RESTART_MERGED_CODE_INTERVAL_MS, default 15 min) / チェック間隔
 */
export function resolveIntervalMs(): number {
  return resolvePositiveIntEnv('RAPITAS_AUTO_RESTART_MERGED_CODE_INTERVAL_MS', DEFAULT_INTERVAL_MS);
}

/**
 * How many consecutive idle polls make a batched merge activate anyway.
 *
 * @returns Poll count (RAPITAS_RESTART_IDLE_BOUNDARY_POLLS, default 2) / 必要な連続アイドル回数
 */
export function resolveIdleBoundaryPolls(): number {
  return resolvePositiveIntEnv('RAPITAS_RESTART_IDLE_BOUNDARY_POLLS', DEFAULT_IDLE_BOUNDARY_POLLS);
}

/**
 * Resolve the minimum interval between boundary restarts.
 *
 * @returns Interval in ms (RAPITAS_RESTART_MIN_INTERVAL_MS, default 60 min) / 最低再起動間隔（ミリ秒）
 */
export function resolveRestartMinIntervalMs(): number {
  return resolvePositiveIntEnv(
    'RAPITAS_RESTART_MIN_INTERVAL_MS',
    DEFAULT_AUTO_RESTART_MIN_INTERVAL_MS,
  );
}

/**
 * Resolve the minimum interval between poller (machinery-merge) restarts.
 *
 * @returns Interval in ms (RAPITAS_AUTO_RESTART_MERGED_CODE_MIN_INTERVAL_MS, default 60 min) / 最低再起動間隔（ミリ秒）
 */
export function resolvePollerMinRestartIntervalMs(): number {
  return resolvePositiveIntEnv(
    'RAPITAS_AUTO_RESTART_MERGED_CODE_MIN_INTERVAL_MS',
    DEFAULT_AUTO_RESTART_MIN_INTERVAL_MS,
  );
}

/**
 * Resolve the minimum interval between dev-restart-on-dry restarts.
 *
 * @returns Interval in ms (RAPITAS_DEV_RESTART_MIN_INTERVAL_MS, default 60 min) / 最低再起動間隔（ミリ秒）
 */
export function resolveDevRestartMinIntervalMs(): number {
  return resolvePositiveIntEnv(
    'RAPITAS_DEV_RESTART_MIN_INTERVAL_MS',
    DEFAULT_AUTO_RESTART_MIN_INTERVAL_MS,
  );
}

/**
 * Resolve the UI-quiet window for the boundary restart.
 *
 * @returns Window in ms (RAPITAS_RESTART_UI_QUIET_MS, default 3 min) / UI静穏窓（ミリ秒）
 */
export function resolveRestartUiQuietMs(): number {
  return resolvePositiveIntEnv('RAPITAS_RESTART_UI_QUIET_MS', DEFAULT_UI_QUIET_MS);
}

/**
 * Resolve how long "auto-merge in progress" alone may hold a restart while a
 * restart wait stops dispatch.
 *
 * @returns Ceiling in ms (RAPITAS_RESTART_MERGE_HOLD_MAX_MS, default 5 min) / 自動マージ見送りの上限（ミリ秒）
 */
export function resolveRestartMergeHoldMaxMs(): number {
  return resolvePositiveIntEnv('RAPITAS_RESTART_MERGE_HOLD_MAX_MS', DEFAULT_MERGE_HOLD_MAX_MS);
}

/**
 * Resolve how long a UI-activity deferral may keep dispatch open during a
 * restart wait, measured from the wait's first UI deferral.
 *
 * @returns Ceiling in ms (RAPITAS_RESTART_UI_HOLD_MAX_MS, default 30 min) / UI利用中の解放の上限
 */
export function resolveRestartUiHoldMaxMs(): number {
  return resolvePositiveIntEnv('RAPITAS_RESTART_UI_HOLD_MAX_MS', DEFAULT_UI_HOLD_MAX_MS);
}

/**
 * Resolve the UI-activity deferral ceiling. Unlike the interval envs, 0 is a
 * valid value (= never defer, restart as soon as the system is quiescent).
 *
 * @returns Deferral ceiling (RAPITAS_RESTART_MAX_DEFERRALS, default 5) / 先送り上限回数
 */
export function resolveRestartMaxDeferrals(): number {
  const raw = process.env.RAPITAS_RESTART_MAX_DEFERRALS;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_DEFERRALS;
}
