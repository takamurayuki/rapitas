/**
 * RestartOnly
 *
 * Restarting the backend because someone asked, without pulling anything
 * first: no fetch, no working-tree check, no fast-forward.
 *
 * `deploy-now.ts` exists to activate merged code, so it refuses a dirty
 * checkout and a checkout with nothing new. Neither is a reason to refuse a
 * plain restart (picking up a local edit, or recovering a process that has
 * gone wrong), and from the phone there was no other way to ask for one.
 *
 * The exit is the same one every other restart path uses: the shared shutdown
 * sequence ending in exit code 75, which the launcher relaunches. dev.js runs
 * its own `git pull --ff-only` on every exit-75 restart (#1563), so this path
 * first leaves a one-shot marker (`skip-pull-marker.ts`) that makes dev.js
 * skip that pull once. backend-wrapper.ps1 never pulls and ignores it.
 */
import { createLogger } from '../../../config/logger';
import { hasRestartSupervisor } from './restart-supervisor';
import { writeLastRestartAt } from './settings-store';
import { clearSkipPullMarker, writeSkipPullMarker } from './skip-pull-marker';
import { isShutdownScheduled } from '../../system/shutdown-reservation';

const logger = createLogger('restart-only');

/** Why a restart request ended the way it did. */
export type RestartOnlyReason =
  /** The shutdown is scheduled; the process exits with 75 shortly. */
  | 'restarting'
  /** An earlier request already scheduled it; nothing new was scheduled. */
  | 'already-restarting'
  /** Nothing would relaunch this process, so exiting would just stop it. */
  | 'no-restart-supervisor'
  /** Some other path is already shutting the process down. */
  | 'shutting-down';

export interface RestartOnlyResult {
  /** True when a restart is (or already was) on its way. */
  restarting: boolean;
  reason: RestartOnlyReason;
}

/**
 * What an attempt needs once everything it awaits has been loaded. Both are
 * synchronous on purpose: the final check, the marker and the reservation run
 * with no await between them, so no other path can reserve the shutdown in a
 * gap the check has already passed.
 */
export interface PreparedRestart {
  /** Whether a shutdown is already scheduled or under way. */
  isShuttingDown: () => boolean;
  /** Reserve and arm the shared shutdown ending in exit 75 (it only arms a timer). */
  scheduleExit: () => void;
}

/** Collaborators, injected so tests neither exit nor load the orchestrator. */
export interface RestartOnlyDeps {
  /** Whether something relaunches the process after exit 75. */
  hasSupervisor: () => boolean;
  /** Load what the attempt needs; the only await in an attempt. */
  prepare: () => Promise<PreparedRestart>;
  /** Ask dev.js to skip its pull on this restart; throws when it cannot. */
  markSkipPull: (at: number) => void;
  /** Withdraw that request, for a restart that ended up not happening. */
  unmarkSkipPull: () => void;
  /** Record the restart in the shared restart floor. */
  stampRestart: (at: number) => void;
  now: () => number;
}

/**
 * Whether any path has scheduled or begun the shared shutdown. The
 * reservation covers the 300ms before the sequence starts, which
 * `orchestrator.isInShutdown()` alone does not see.
 *
 * @param inShutdown - Whether the orchestrator's shutdown has begun / 終了処理が始まったか
 * @returns True when the process is already on its way out / 終了予定なら true
 */
export function anyShutdownPending(inShutdown: () => boolean): boolean {
  if (isShutdownScheduled()) return true;
  return inShutdown();
}

/**
 * Build a restart-only request handler with its own "already requested" mark.
 *
 * @param deps - Collaborators / 依存
 * @returns A function that requests the restart / 再起動を依頼する関数
 */
export function createRestartOnly(deps: RestartOnlyDeps): () => Promise<RestartOnlyResult> {
  // NOTE: Set only once the exit is actually scheduled, and never cleared.
  // Once the shutdown is scheduled this process is going away, and the
  // relaunched process starts with a fresh module.
  let requested = false;
  // The attempt in flight. An overlapping request waits for it instead of
  // reading "already restarting" off a mark the attempt may still fail to earn.
  let inFlight: Promise<RestartOnlyResult> | null = null;

  /** One attempt: load, then the final check, the marker, the stamp, the exit. */
  async function attempt(): Promise<RestartOnlyResult> {
    if (!deps.hasSupervisor()) {
      logger.warn('restart request refused: nothing would relaunch this process after exit 75');
      return { restarting: false, reason: 'no-restart-supervisor' };
    }
    // A failure here (a module that does not load) leaves nothing behind: no
    // marker, no stamp, no exit, and the caller gets a 500 it can retry.
    const prepared = await deps.prepare();

    // NOTE: No await from here to the end of the attempt. Another path (a
    // /shutdown with exit 0) reserving during an await after the check would
    // otherwise get a second, exit-75 reservation on top, answered "restarting".
    if (prepared.isShuttingDown()) return { restarting: false, reason: 'shutting-down' };

    const at = deps.now();
    // Before the exit: if this throws, nothing has been scheduled and the
    // caller gets a 500 it can retry, instead of a restart that pulls.
    deps.markSkipPull(at);
    try {
      // Same stamp deploy-now writes, so an automatic restart does not land
      // right after this one (task 1548).
      deps.stampRestart(at);
      prepared.scheduleExit();
    } catch (err) {
      // Nothing is going down; a marker left behind would make some later,
      // unrelated exit-75 restart skip its pull.
      deps.unmarkSkipPull();
      throw err;
    }
    requested = true;
    logger.info('restart requested — restarting without pulling');
    return { restarting: true, reason: 'restarting' };
  }

  return async () => {
    if (requested) return { restarting: true, reason: 'already-restarting' };
    if (inFlight) {
      // Shares the outcome, failures included: a request that overlapped a
      // failed attempt must not be told the restart is coming.
      const result = await inFlight;
      return result.restarting ? { restarting: true, reason: 'already-restarting' } : result;
    }
    inFlight = attempt();
    try {
      return await inFlight;
    } finally {
      inFlight = null;
    }
  };
}

/**
 * Load the orchestrator and the shutdown sequence, and bind them into the
 * synchronous check and exit an attempt runs back to back.
 * Dynamic imports keep both graphs out of this module's static dependencies,
 * as runtime-smoke does in shutdown-sequence.
 */
async function prepareProcessRestart(): Promise<PreparedRestart> {
  const [{ orchestrator }, { scheduleShutdownSequence }] = await Promise.all([
    import('../../core/orchestrator-instance'),
    import('../../system/shutdown-sequence'),
  ]);
  return {
    isShuttingDown: () => anyShutdownPending(() => orchestrator.isInShutdown()),
    scheduleExit: () => scheduleShutdownSequence('[restart-only]', 75),
  };
}

/** The process-wide handler mounted by the deploy routes. */
export const restartOnly = createRestartOnly({
  hasSupervisor: () => hasRestartSupervisor(),
  prepare: prepareProcessRestart,
  markSkipPull: writeSkipPullMarker,
  unmarkSkipPull: clearSkipPullMarker,
  stampRestart: writeLastRestartAt,
  now: () => Date.now(),
});
