/**
 * Verification Gate Reuse
 *
 * Read-only lookup that lets the post-verify.md pass/fail gate (runVerificationGate)
 * adopt an earlier passing run on exactly the same code instead of running
 * lint/typecheck/tests again, waiting first for one that is still running on that
 * code. It writes no job record: the gate has its own outcome, and the used run
 * id is returned for the caller to log.
 * Not responsible for deciding which runs qualify — findReusablePassingJob is.
 */
import { createLogger } from '../../config/logger';
import type { VerificationResult } from '../agents/verification/automated-verifier';
import { waitForMeasurement } from './verification-job-inflight';

const log = createLogger('services:workflow:verification-gate-reuse');

/** An earlier passing run adopted by the gate. */
export interface ReusedGatePass {
  /** The run whose result was adopted. / 使い回した実行のID */
  runId: string;
  /** The gate result derived from that run (always a pass). / 合格の結果 */
  result: VerificationResult;
}

/**
 * Find an earlier passing run whose fingerprint equals the code now.
 *
 * NOTE: tamperAllowlist is NOT part of the fingerprint, and the gate builds it
 * only when the task has no plan. A non-empty allowlist therefore means the
 * earlier run was judged against different tamper rules, so reuse is skipped
 * (task 1829 decision D1). Every failure path answers null — reuse is an
 * optimisation and must never change the verdict. Imports are lazy so test
 * files that mock the store without findReusablePassingJob keep running the gate.
 *
 * @param taskId - Task being verified. / 対象タスクID
 * @param worktreePath - The task's worktree. / worktreeパス
 * @param planContent - plan.md as the gate loaded it, or null. / plan.md の内容
 * @param tamperAllowlist - The gate's allowlist (plan-less tasks only). / tamper 許可パス
 * @returns The reused run, or null when the gate must run. / 使い回した実行、無ければ null
 */
export async function findReusableGatePass(
  taskId: number,
  worktreePath: string,
  planContent: string | null,
  tamperAllowlist: string[] | undefined,
): Promise<ReusedGatePass | null> {
  try {
    if (!planContent && tamperAllowlist && tamperAllowlist.length > 0) {
      log.info(
        { taskId, reason: 'allowlist-not-in-fingerprint' },
        '[verification-gate] reuse skipped',
      );
      return null;
    }
    const [store, keyModule] = await Promise.all([
      import('./verification-job-store'),
      import('./verification-cache-key'),
    ]);
    if (
      typeof store.findReusablePassingJob !== 'function' ||
      typeof keyModule.buildCacheInputs !== 'function' ||
      typeof keyModule.computeVerificationCacheKey !== 'function'
    ) {
      return null;
    }
    const currentKey = async (): Promise<string | null> => {
      const inputs = await keyModule.buildCacheInputs(taskId, worktreePath);
      // NOTE: The gate and the fingerprint read the plan separately. If they differ (e.g. the
      // gate failed to read it and ran its tamper check without a plan), a pass measured against
      // the fingerprint's plan says nothing about the gate's input — run instead (F3).
      if ((inputs.planContent || null) !== (planContent || null)) {
        log.info(
          { taskId, reason: 'plan-differs-from-fingerprint' },
          '[verification-gate] reuse skipped',
        );
        return null;
      }
      return keyModule.computeVerificationCacheKey(inputs);
    };
    let key = await currentKey();
    // NOTE: Only a recorded pass is adopted below; after a failure or the wait limit the gate
    // runs itself. The code may have moved while waiting, so it is fingerprinted again.
    if (key && (await waitForMeasurement(taskId, key))) key = await currentKey();
    if (!key) return null;
    const earlier = await store.findReusablePassingJob(taskId, key);
    // NOTE: "Passing" is the store's rule (ok === true, not unverifiable). It is not re-derived
    // from per-check ok: advisory checks such as scope may be NG in an overall pass (F1).
    if (!earlier || !Array.isArray(earlier.checks) || earlier.checks.length === 0) return null;
    if (earlier.ok !== true || earlier.unverifiable === true) return null;
    // NOTE: A fresh run with an indeterminate check yields verdict 'unknown', never 'pass'
    // (automated-verifier.ts). Reusing would flip it to 'pass' and change draft handling (F2).
    if (earlier.checks.some((c) => c.indeterminate === true)) return null;
    const recorded = (earlier as { verdict?: string }).verdict;
    if (recorded !== undefined && recorded !== 'pass') return null;
    return {
      runId: earlier.runId,
      result: {
        ok: true,
        verdict: 'pass',
        checks: earlier.checks,
        changedFiles: earlier.changedFiles ?? [],
        summary: typeof earlier.summary === 'string' ? earlier.summary : 'reused earlier pass',
      },
    };
  } catch (err) {
    log.warn({ err, taskId }, '[verification-gate] reuse lookup failed — running the gate');
    return null;
  }
}
