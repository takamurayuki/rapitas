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
 * sequence ending in exit code 75, which the launcher relaunches. Not
 * responsible for what the launcher does on relaunch — dev.js runs its own
 * `git pull --ff-only` on every exit-75 restart (#1563), and that is outside
 * this process.
 */
import { createLogger } from '../../../config/logger';
import { hasRestartSupervisor } from './restart-supervisor';
import { writeLastRestartAt } from './settings-store';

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
  /** Whether a shutdown is already under way. */
  isShuttingDown: () => Promise<boolean>;
  /** Start the shared shutdown sequence ending in exit 75 (it only arms a timer). */
  scheduleExit: () => Promise<void>;
  /** Record the restart in the shared restart floor. */
  stampRestart: (at: number) => void;
  now: () => number;
}

/**
 * Build a restart-only request handler with its own "already requested" mark.
 *
 * @param deps - Collaborators / 依存
 * @returns A function that requests the restart / 再起動を依頼する関数
 */
export function createRestartOnly(deps: RestartOnlyDeps): () => Promise<RestartOnlyResult> {
  // NOTE: Never cleared. Once the shutdown is scheduled this process is going
  // away, and the relaunched process starts with a fresh module.
  let requested = false;

  return async () => {
    if (requested) return { restarting: true, reason: 'already-restarting' };
    if (!deps.hasSupervisor()) {
      logger.warn('restart request refused: nothing would relaunch this process after exit 75');
      return { restarting: false, reason: 'no-restart-supervisor' };
    }
    if (await deps.isShuttingDown()) return { restarting: false, reason: 'shutting-down' };
    // Re-checked after the await: an overlapping request may have won meanwhile.
    if (requested) return { restarting: true, reason: 'already-restarting' };
    requested = true;

    // Same stamp deploy-now writes, so an automatic restart does not land right
    // after this one (task 1548).
    deps.stampRestart(deps.now());
    try {
      await deps.scheduleExit();
    } catch (err) {
      // Nothing is going down, so a later request must be able to try again.
      requested = false;
      throw err;
    }
    logger.info('restart requested — restarting without pulling');
    return { restarting: true, reason: 'restarting' };
  };
}

/** The process-wide handler mounted by the deploy routes. */
export const restartOnly = createRestartOnly({
  hasSupervisor: () => hasRestartSupervisor(),
  // Dynamic imports keep the orchestrator and the shutdown graph out of this
  // module's static dependencies, as runtime-smoke does in shutdown-sequence.
  isShuttingDown: async () => {
    const { orchestrator } = await import('../../core/orchestrator-instance');
    return orchestrator.isInShutdown();
  },
  scheduleExit: async () => {
    const { scheduleShutdownSequence } = await import('../../system/shutdown-sequence');
    scheduleShutdownSequence('[restart-only]', 75);
  },
  stampRestart: writeLastRestartAt,
  now: () => Date.now(),
});
