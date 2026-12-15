/**
 * auto-restart-merged-code / aux-children
 *
 * Counts the auxiliary CLI children a restart must wait for. Not responsible
 * for reaping them; the process tracker's sweep owns that.
 */

import { countLiveTrackedProcesses } from '../../agents/agent-process-tracker';
import { MAX_CLI_TIMEOUT_MS } from '../../../utils/ai-client/claude-cli-timeouts';

/**
 * How long a tracked CLI child may hold a restart. No aux call outlives
 * MAX_CLI_TIMEOUT_MS, and agent runs are held by the active-executions gate,
 * which is checked first. An older live child is an orphan or a reused PID.
 * NOTE: The 12/04–12/06 cycle logs show aux waits of 45–56 minutes; the
 * tracker's warning now names such a child so the next one can be identified.
 */
export const AUX_CHILD_MAX_AGE_MS = MAX_CLI_TIMEOUT_MS + 5 * 60_000;

/**
 * Number of live aux CLI children young enough to be a real call in flight.
 *
 * @param now - Clock for the age check / 経過時間の判定に使う現在時刻
 * @returns Children the restart should wait for / 再起動が待つべき子プロセス数
 */
export function countBlockingAuxChildren(now: number = Date.now()): number {
  return countLiveTrackedProcesses('cli-agent', { maxAgeMs: AUX_CHILD_MAX_AGE_MS, now });
}
