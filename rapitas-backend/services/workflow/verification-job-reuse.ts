/**
 * Verification Job Reuse
 *
 * Lets a verification job record another run on exactly the same code (an
 * earlier pass or timeout failure, or one it waited for) instead of running lint/typecheck/tests
 * again. Which earlier runs qualify is decided by findReusablePassingJob, which
 * running ones by verification-job-inflight.ts; this module only turns the
 * other run into this job's finish record.
 */
import { createLogger } from '../../config/logger';
import type { VerificationResult } from '../agents/verification/automated-verifier';
import { buildCacheInputs, computeVerificationCacheKey } from './verification-cache-key';
import { environmentSnapshotOnce, type EnvironmentNow } from './verification-environment-snapshot';
import type { EnvironmentMismatch } from './verification-environment-mismatch';
import type { SharedMeasurement } from './verification-job-inflight';
import {
  failedCheckNamesOf,
  type VerificationJobOutcome,
  type VerificationJobRecord,
} from './verification-job-record';

const log = createLogger('services:workflow:verification-job-reuse');

/**
 * An environment id computed on first use and kept for this job, so the reuse
 * lookup and the start of the measurement share one computation.
 *
 * @param taskId - Task to verify. / 対象タスクID
 * @param worktreePath - Task's agent worktree. / worktreeパス
 * @returns A getter for the id. / 識別子を返す関数
 */
export function environmentIdOnce(taskId: number, worktreePath: string): EnvironmentNow {
  return environmentSnapshotOnce(taskId, worktreePath);
}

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
 * @param environmentNow - This job's environment id. / このジョブの環境識別子
 * @returns The reused result, or null when the gate must run. / 使い回した結果
 */
export async function reuseEarlierPass(
  taskId: number,
  runId: string,
  key: string | null,
  startedAt: number,
  environmentNow?: EnvironmentNow,
  report?: (mismatch: EnvironmentMismatch) => void,
): Promise<VerificationResult | null> {
  if (!key) return null;
  const store = await import('./verification-job-store');
  if (typeof store.findReusablePassingJob !== 'function') return null;
  const earlier = await store.findReusablePassingJob(taskId, key, environmentNow, report);
  if (!earlier?.checks) return null;
  const note = `> Reused the passing run ${earlier.runId} on identical code.`;
  return recordCopy(taskId, runId, key, startedAt, earlier, true, note);
}

/**
 * Record an earlier run that failed only because of time limits as this job's
 * result, instead of spending the same minutes again (task 1860). The result stays
 * a failure: nothing here can turn into a pass.
 *
 * @param taskId - Task to verify. / 対象タスクID
 * @param runId - This job's id. / ジョブID
 * @param key - Fingerprint of the code now. / 現在のコードの指紋
 * @param startedAt - When this job began (epoch ms). / 開始時刻
 * @param environmentNow - This job's environment id. / このジョブの環境識別子
 * @returns The reused failure, or null when the gate must run. / 使い回した結果
 */
export async function reuseEarlierTimeoutFailure(
  taskId: number,
  runId: string,
  key: string | null,
  startedAt: number,
  environmentNow?: EnvironmentNow,
  report?: (mismatch: EnvironmentMismatch) => void,
): Promise<VerificationResult | null> {
  if (!key) return null;
  const store = await import('./verification-job-store');
  if (typeof store.findReusableTimeoutFailure !== 'function') return null;
  const earlier = await store.findReusableTimeoutFailure(taskId, key, environmentNow, report);
  if (!earlier?.checks) return null;
  const note =
    `> Reused run ${earlier.runId} on identical code: it failed only because of time limits ` +
    `(measured ${earlier.finishedAt}). It is measured again after the code changes or in an hour.`;
  return recordCopy(taskId, runId, key, startedAt, earlier, false, note);
}

/** The criteria snapshot `earlier` was judged against, or undefined when none is in reach. */
async function carriedCriteria(
  taskId: number,
  earlier: VerificationJobRecord,
): Promise<string[] | undefined> {
  if (Array.isArray(earlier.acceptanceCriteria)) return earlier.acceptanceCriteria;
  try {
    const [{ findCriteria }, { getJobByRunId }] = await Promise.all([
      import('./verify-claim-template'),
      import('./verification-job-store'),
    ]);
    return (await findCriteria(taskId, earlier, getJobByRunId)) ?? undefined;
  } catch {
    // The reuse itself must not fail on a snapshot that cannot be read.
    return undefined;
  }
}

/** Write `earlier`'s verdict as this job's finish record. */
async function recordCopy(
  taskId: number,
  runId: string,
  key: string,
  startedAt: number,
  earlier: VerificationJobRecord,
  ok: boolean,
  note: string,
): Promise<VerificationResult> {
  const checks = earlier.checks!;
  const result: VerificationResult = {
    ok,
    verdict: ok ? 'pass' : 'fail',
    checks,
    changedFiles: earlier.changedFiles ?? [],
    summary: typeof earlier.summary === 'string' ? earlier.summary : 'reused earlier run',
    ...(checks.some((c) => c.unverifiable) ? { unverifiable: true } : {}),
  };
  const store = await import('./verification-job-store');
  await store.recordJobFinish(taskId, runId, {
    status: 'completed',
    ok,
    unverifiable: false,
    machineChecksOk: ok,
    failedCheckNames: failedCheckNamesOf(checks),
    checks,
    changedFiles: result.changedFiles,
    summary: earlier.summary,
    markdown: `${note}\n\n${earlier.markdown ?? ''}`,
    durationMs: Date.now() - startedAt,
    fingerprintAtFinish: key,
    reusedFromRunId: earlier.runId,
    commands: earlier.commands,
    selfReview: earlier.selfReview,
    environmentId: earlier.environmentId,
    environmentParts: earlier.environmentParts,
    // NOTE: The snapshot is carried on a pass too, resolved through the chain when
    // `earlier` is itself a reuse. Without it every reuse added one link between the
    // claim template and the criteria (task 1971, 2026-12-17: nine links, no template).
    acceptanceCriteria: await carriedCriteria(taskId, earlier),
  });
  log.info({ taskId, runId, reusedFrom: earlier.runId, ok }, '[self-verification] reused a run');
  return result;
}

/**
 * Record the verdict this job waited for. Unconfirmed instead when the code or
 * the task inputs changed while it waited.
 *
 * @param taskId - Task to verify. / 対象タスクID
 * @param runId - This job's id. / ジョブID
 * @param worktreePath - Task's agent worktree. / worktreeパス
 * @param key - Fingerprint this job started with. / 開始時の指紋
 * @param shared - The measurement that was waited for. / 待った測定の結果
 * @param startedAt - When this job began (epoch ms). / 開始時刻
 * @returns Whether the verdict was recorded as confirmed. / 確定として記録したか
 */
export async function recordJoinedResult(
  taskId: number,
  runId: string,
  worktreePath: string,
  key: string | null,
  shared: SharedMeasurement,
  startedAt: number,
): Promise<boolean> {
  const keyNow = await computeVerificationCacheKey(await buildCacheInputs(taskId, worktreePath));
  const confirmed = keyNow !== null && keyNow === key;
  const { recorded } = shared;
  const markdown = `> Waited for run ${shared.runId} on identical code.\n\n${recorded.markdown ?? ''}`;
  // NOTE: checkTiming is left out — this job ran nothing, and copying it would
  // count the same minutes twice.
  const common = {
    status: 'completed' as const,
    durationMs: Date.now() - startedAt,
    fingerprintAtFinish: keyNow,
    reusedFromRunId: shared.runId,
    commands: recorded.commands,
    selfReview: recorded.selfReview,
    machineChecksOk: recorded.machineChecksOk,
    failedCheckNames: recorded.failedCheckNames,
  };
  const outcome: VerificationJobOutcome = confirmed
    ? { ...recorded, ...common, markdown, checkTiming: undefined }
    : {
        ...common,
        ok: false,
        unverifiable: true,
        unverifiableReason: keyNow ? 'inputs_changed' : 'fingerprint_unavailable',
        summary: 'Verification inputs changed while waiting; verification is unconfirmed.',
        markdown: `# Verification unconfirmed\n${markdown}`,
      };
  const store = await import('./verification-job-store');
  await store.recordJobFinish(taskId, runId, outcome);
  log.info(
    { taskId, runId, reusedFrom: shared.runId, confirmed },
    '[self-verification] joined a running measurement',
  );
  return confirmed;
}
