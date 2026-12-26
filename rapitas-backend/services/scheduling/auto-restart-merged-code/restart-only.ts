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

/** Collaborators, injected so tests neither exit nor load the orchestrator. */
export interface RestartOnlyDeps {
  /** Whether something relaunches the process after exit 75. */
  hasSupervisor: () => boolean;
  /** Whether a shutdown is already scheduled or under way. */
  isShuttingDown: () => Promise<boolean>;
  /** Ask dev.js to skip its pull on this restart; throws when it cannot. */
  markSkipPull: (at: number) => void;
  /** Withdraw that request, for a restart that ended up not happening. */
  unmarkSkipPull: () => void;
  /** Start the shared shutdown sequence ending in exit 75 (it only arms a timer). */
  scheduleExit: () => Promise<void>;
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
export async function anyShutdownPending(
  inShutdown: () => Promise<boolean> = orchestratorInShutdown,
): Promise<boolean> {
  if (isShutdownScheduled()) return true;
  return inShutdown();
}

/** Loaded lazily to keep the orchestrator out of this module's static graph. */
async function orchestratorInShutdown(): Promise<boolean> {
  const { orchestrator } = await import('../../core/orchestrator-instance');
  return orchestrator.isInShutdown();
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

  /** One attempt: the checks, the marker, the stamp, the exit. */
  async function attempt(): Promise<RestartOnlyResult> {
    if (!deps.hasSupervisor()) {
      logger.warn('restart request refused: nothing would relaunch this process after exit 75');
      return { restarting: false, reason: 'no-restart-supervisor' };
    }
    if (await deps.isShuttingDown()) return { restarting: false, reason: 'shutting-down' };

    const at = deps.now();
    // Before the exit: if this throws, nothing has been scheduled and the
    // caller gets a 500 it can retry, instead of a restart that pulls.
    deps.markSkipPull(at);
    try {
      // Same stamp deploy-now writes, so an automatic restart does not land
      // right after this one (task 1548).
      deps.stampRestart(at);
      await deps.scheduleExit();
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

/** The process-wide handler mounted by the deploy routes. */
export const restartOnly = createRestartOnly({
  hasSupervisor: () => hasRestartSupervisor(),
  isShuttingDown: () => anyShutdownPending(),
  markSkipPull: writeSkipPullMarker,
  unmarkSkipPull: clearSkipPullMarker,
  // Dynamic import keeps the shutdown graph out of this module's static
  // dependencies, as runtime-smoke does in shutdown-sequence.
  scheduleExit: async () => {
    const { scheduleShutdownSequence } = await import('../../system/shutdown-sequence');
    scheduleShutdownSequence('[restart-only]', 75);
  },
  stampRestart: writeLastRestartAt,
  now: () => Date.now(),
});
