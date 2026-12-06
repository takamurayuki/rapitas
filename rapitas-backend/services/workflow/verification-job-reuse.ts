/**
 * Verification Job Reuse
 *
 * Lets a verification job record an earlier passing run on exactly the same
 * code instead of running lint/typecheck/tests again. Which runs qualify is
 * decided by findReusablePassingJob (verification-job-store.ts); this module
 * only turns the earlier run into this job's finish record.
 */
import { createLogger } from '../../config/logger';
import type { VerificationResult } from '../agents/verification/automated-verifier';

const log = createLogger('services:workflow:verification-job-reuse');

/**
 * Record an earlier passing run on exactly this code as this job's result.
 *
 * NOTE: the same gate ran up to three times per verify round on unchanged
 * code (2026-12-07). The store is imported lazily so test files that mock it
 * without findReusablePassingJob keep running the gate as before.
 *
 * @param taskId - Task to verify. / 対象タスクID
 * @param runId - This job's id. / ジョブID
 * @param key - Fingerprint of the code now. / 現在のコードの指紋
 * @param startedAt - When this job began (epoch ms). / 開始時刻
 * @returns The reused result, or null when the gate must run. / 使い回した結果
 */
export async function reuseEarlierPass(
  taskId: number,
  runId: string,
  key: string | null,
  startedAt: number,
): Promise<VerificationResult | null> {
  if (!key) return null;
  const store = await import('./verification-job-store');
  if (typeof store.findReusablePassingJob !== 'function') return null;
  const earlier = await store.findReusablePassingJob(taskId, key);
  if (!earlier?.checks) return null;
  const result: VerificationResult = {
    ok: true,
    verdict: 'pass',
    checks: earlier.checks,
    changedFiles: earlier.changedFiles ?? [],
    summary: typeof earlier.summary === 'string' ? earlier.summary : 'reused earlier pass',
  };
  await store.recordJobFinish(taskId, runId, {
    status: 'completed',
    ok: true,
    unverifiable: false,
    machineChecksOk: true,
    failedCheckNames: [],
    checks: result.checks,
    changedFiles: result.changedFiles,
    summary: earlier.summary,
    markdown: `> Reused the passing run ${earlier.runId} on identical code.\n\n${earlier.markdown ?? ''}`,
    durationMs: Date.now() - startedAt,
    fingerprintAtFinish: key,
    reusedFromRunId: earlier.runId,
  });
  log.info({ taskId, runId, reusedFrom: earlier.runId }, '[self-verification] reused passing run');
  return result;
}
