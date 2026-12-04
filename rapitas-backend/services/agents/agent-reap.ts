/**
 * agent-reap
 *
 * After an agent CLI exits, reap what it left running: its own tree, and —
 * when it ran inside a task worktree — processes whose command line names
 * that worktree. Not responsible for deciding what is safe to kill:
 * killProcessTreeSafely keeps the backend and its ancestors out of reach.
 *
 * NOTE: Verifiers started apps with start.bat / Start-Process, which detaches
 * them from the agent's tree. The reap only knew the agent's descendants, so
 * server.exe / worker.exe stayed up holding port 8090 and every following
 * verification of trendline task 1520 failed with "port in use" (2026-11-22).
 */
import { captureDescendants, killProcessTreeSafely } from './agent-process-tracker';
import type { ProcessIdentity } from './process-kill/verified-kill';
import {
  isTaskWorktreePath,
  sweepPhaseResidue,
  type PhaseEndReason,
} from './process-kill/phase-residue-sweep';
import { msToTicks } from '../../../scripts/process-kill/verified-kill.cjs';
import { createLogger } from '../../config/logger';

const logger = createLogger('agent-reap');

/** Grace after the CLI's stdio closed; on Windows that is not process exit. */
const REAP_DELAY_MS = 3000;

/** Side effects of {@link scheduleAgentReap}, injectable for tests. */
export interface ReapDeps {
  capture: (
    pid: number,
    workdir: undefined,
    rootIdentity: ProcessIdentity | null,
  ) => ProcessIdentity[];
  kill: (
    pid: number,
    opts: { rootIdentity: ProcessIdentity | null; knownTargets: Iterable<ProcessIdentity> },
  ) => boolean;
  schedule: (fn: () => void) => void;
  /**
   * Phase-end residue sweep of the worktree (task 1575). Omitted = no sweep.
   */
  sweepResidue?: (
    workDir: string,
    opts: { reason: PhaseEndReason; phaseEndedAt: number },
  ) => Promise<unknown>;
  now?: () => number;
}

const liveDeps: ReapDeps = {
  capture: captureDescendants,
  kill: killProcessTreeSafely,
  schedule: (fn) => {
    const timer = setTimeout(fn, REAP_DELAY_MS);
    (timer as { unref?: () => void }).unref?.();
  },
  sweepResidue: sweepPhaseResidue,
  now: Date.now,
};

/**
 * Schedule the post-exit reap of an agent CLI.
 *
 * @param pid - The exited CLI's PID / 終了した CLI の PID
 * @param workDir - Directory the CLI ran in / CLI の作業ディレクトリ
 * @param deps - Side effects / 副作用
 */
export function scheduleAgentReap(
  pid: number,
  workDir: string | undefined,
  deps: ReapDeps = liveDeps,
  rootIdentity: ProcessIdentity | null = null,
): void {
  const phaseEndedAt = (deps.now ?? Date.now)();
  const cutoff = BigInt(msToTicks(phaseEndedAt));
  const known = deps
    .capture(pid, undefined, rootIdentity)
    .filter((t) => /^\d+$/.test(t.birth ?? '') && BigInt(t.birth!) <= cutoff);
  const workdir = isTaskWorktreePath(workDir) ? workDir : undefined;
  deps.schedule(() => {
    deps.kill(pid, { knownTargets: known, rootIdentity });
    // NOTE: Task 1575 — then make sure nothing the phase started is left in
    // its worktree (recorded descendants included), checking identities.
    if (workdir && deps.sweepResidue) {
      void deps
        .sweepResidue(workdir, { reason: 'phase-complete', phaseEndedAt })
        .catch((err: unknown) =>
          logger.warn({ err, workdir }, '[agent-reap] residue sweep failed'),
        );
    }
  });
}
