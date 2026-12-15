/**
 * RuntimeVerificationStage
 *
 * Runs the runtime smoke check as one heavy check and preserves its failures
 * as evidence rather than silently omitting the check. A run with nothing to
 * check returns without queueing for the slot. Not responsible for the smoke
 * check itself (runtime-smoke/).
 */
import type { VerificationCheck } from './automated-verifier';
import { createLogger } from '../../../config/logger';
import { withHeavyCheckSlot } from './heavy-check-slot';
import { runtimeTouchedBy } from './runtime-smoke/runtime-scope';
const log = createLogger('verification:runtime-stage');

/**
 * Whether the smoke check could produce a result, judged without the slot
 * (task 1805). Mirrors the two `null` exits of runRuntimeSmokeCheck, which
 * re-reads the config inside the slot and stays authoritative.
 */
async function isRuntimeApplicable(
  workdir: string,
  taskId?: number,
  changedFiles?: readonly string[],
): Promise<boolean> {
  if (process.env.RAPITAS_RUNTIME_VERIFY === '0') return false;
  try {
    const { resolveRuntimeConfig } = await import('./runtime-smoke/runtime-config');
    // A broken config is non-null: it must still reach the check and fail there.
    const resolved = await resolveRuntimeConfig({ workdir, taskId });
    if (resolved === null) return false;
    // A change that cannot reach the launched app skips the launch (runtime-scope.ts).
    const start = resolved.config?.start;
    if (start && changedFiles && !runtimeTouchedBy(start, changedFiles)) {
      log.info({ taskId, start }, 'Runtime smoke skipped: no change reaches the launched app');
      return false;
    }
    return true;
  } catch (err) {
    // Never drop the check because its applicability could not be read.
    log.warn({ err, workdir, taskId }, 'Runtime applicability unknown; running the check');
    return true;
  }
}

/**
 * Runs the runtime smoke check while holding the cross-task heavy-check slot
 * (task 1553): launching the app and driving the browser is as heavy as a
 * tsc, so another task's tsc/tests wait for it and vice versa. The slot covers
 * launch, the browser check and the lease release done inside
 * runRuntimeSmokeCheck; an idle server left in the registry afterwards holds
 * no slot. The runtime's own timers start inside runRuntimeSmokeCheck, so time
 * spent waiting for the slot is never counted against them.
 *
 * NOTE: Nothing under runtime-smoke/ may take the heavy slot (runCmd heavy /
 * withHeavyCheckSlot) — it would wait on the slot this stage holds and deadlock.
 *
 * @param workdir - Worktree to check. / 検査する worktree
 * @param taskId - Task id, for leases and logs. / タスク ID
 * @param changedFiles - The diff's changed files; when none reach the launched app, the stage is
 *          skipped. Omitted means unknown and the app is launched. / 変更されたファイル
 * @returns The runtime check, null when not applicable, or an unverifiable one when it could not
 *          run. / runtime の検査結果（対象外は null）
 */
export async function runRuntimeVerificationStage(
  workdir: string,
  taskId?: number,
  changedFiles?: readonly string[],
): Promise<VerificationCheck | null> {
  try {
    const { runRuntimeSmokeCheck } = await import('./runtime-smoke');
    if (!(await isRuntimeApplicable(workdir, taskId, changedFiles))) return null;
    return await withHeavyCheckSlot(`runtime-smoke:${taskId ?? 'adhoc'}`, () =>
      runRuntimeSmokeCheck(workdir, 'adhoc', taskId),
    );
  } catch (err) {
    log.warn({ err, workdir }, 'Runtime verification could not execute');
    return {
      name: 'runtime',
      ran: false,
      ok: false,
      unverifiable: true,
      errorCount: 0,
      details: `Runtime verification unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
