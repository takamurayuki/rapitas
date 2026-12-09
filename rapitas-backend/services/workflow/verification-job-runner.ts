/**
 * Verification Job Runner
 *
 * Splits the implementer self-verification flow into a fast synchronous part
 * (`beginVerificationRun`, now in verification-job-begin.ts and re-exported
 * here) and a slow background part (`runVerificationGateAndRecord`
 * — actually run lint/typecheck/tests/runtime and persist the finish event).
 * The POST handler (workflow-handlers-verification.ts) awaits only the fast
 * part before responding; the slow part continues after the HTTP response
 * has been sent so a client disconnect (task 899: idleTimeout=30 on
 * index.ts) can no longer lose the result. Cache-identity logic
 * (`computeVerificationCacheKey`/`buildCacheInputs`) is unchanged from the
 * prior synchronous handler and now lives in verification-cache-key.ts. Both
 * parts also write the cross-process activity marker (self-verification-activity)
 * that agent watchdogs read so they do not kill an agent waiting on the gate.
 */
import { createLogger } from '../../config/logger';
import {
  runAutomatedVerification,
  renderVerificationMarkdown,
} from '../agents/verification/automated-verifier';
import {
  buildCacheInputs,
  computeVerificationCacheKey,
  type VerificationCacheInputs,
} from './verification-cache-key';
import { recordJobFinish } from './verification-job-store';
import {
  countChecks,
  failedCheckNamesOf,
  type VerificationJobOutcome,
} from './verification-job-record';
import { withCommandEvidence, type CommandEvidence } from '../agents/verification/command-evidence';
import {
  createCheckTimingLog,
  snapshotCheckTiming,
  withCheckTimingLog,
} from '../agents/verification/check-timing';
import type { VerificationResult } from '../agents/verification/automated-verifier';
import { getActivityStore, type ActivityOutcome } from './self-verification-activity';
import { runSelfReviewForJob } from './self-check/self-review-once';
import {
  environmentIdOnce,
  recordJoinedResult,
  reuseEarlierPass,
  reuseEarlierTimeoutFailure,
} from './verification-job-reuse';
import { acquireMeasurement, type MeasurementLease } from './verification-job-inflight';
import { computeEnvironmentId } from './verification-environment';
import type { EnvironmentMismatch } from './verification-environment-mismatch';
import { safeMark } from './verification-job-begin';
import type { SelfReviewResult } from './self-check/self-review-runner';

// NOTE: Re-exported so existing importers and mock.module of this file keep working after the split.
export {
  buildCacheInputs,
  computeVerificationCacheKey,
  type VerificationCacheInputs,
} from './verification-cache-key';
export { beginVerificationRun, type BeginVerificationRunResult } from './verification-job-begin';

const log = createLogger('services:workflow:verification-job-runner');

/**
 * Run the automated verification gate on the task's worktree and persist the
 * finish event. Called WITHOUT being awaited by the POST handler — it keeps
 * running after the HTTP response has been sent, so a client disconnect
 * cannot lose the result. Never throws: any failure is captured and recorded
 * as a `failed` finish event instead.
 *
 * @param taskId - Task to verify. / 対象タスクID
 * @param runId - Job identifier from {@link beginVerificationRun}. / ジョブID
 * @param worktreePath - Task's agent worktree. / worktreeパス
 * @param cacheInputsBefore - Inputs captured at start time. / 開始時点の入力
 * @param keyBefore - Fingerprint captured at start time. / 開始時点の指紋
 * @returns The gate result (reused or fresh), or null when the run failed. / 検査の結果
 */
export async function runVerificationGateAndRecord(
  taskId: number,
  runId: string,
  worktreePath: string,
  cacheInputsBefore: VerificationCacheInputs,
  keyBefore: string | null,
): Promise<VerificationResult | null> {
  const startedAt = Date.now();
  const commands: CommandEvidence[] = [];
  const timing = createCheckTimingLog();
  // Default covers the crash path; overwritten once the gate produced a verdict.
  let outcome: ActivityOutcome = { ok: false, unverifiable: true, passed: 0, failed: 0 };
  let lease: MeasurementLease | null = null;
  try {
    // NOTE: Must stay the first await — it registers this run synchronously, so
    // two simultaneous requests for the same code cannot both measure.
    const slot = await acquireMeasurement(taskId, keyBefore, cacheInputsBefore);
    lease = slot.lease;
    if (slot.shared) {
      const { result } = slot.shared;
      const confirmed = await recordJoinedResult(
        taskId,
        runId,
        worktreePath,
        keyBefore,
        slot.shared,
        startedAt,
      );
      outcome = {
        ok: confirmed && result.ok,
        unverifiable: !confirmed,
        ...countChecks(result.checks),
      };
      return result;
    }
    const environmentAtStart = environmentIdOnce(taskId, worktreePath);
    let mismatch: EnvironmentMismatch | undefined;
    const noteMismatch = (m: EnvironmentMismatch) => (mismatch ??= m);
    const reuseArgs = [
      taskId,
      runId,
      keyBefore,
      startedAt,
      environmentAtStart,
      noteMismatch,
    ] as const;
    const reused =
      (await reuseEarlierPass(...reuseArgs)) ?? (await reuseEarlierTimeoutFailure(...reuseArgs));
    if (reused) {
      outcome = { ok: reused.ok, unverifiable: false, ...countChecks(reused.checks) };
      return reused;
    }
    const verificationOptions = {
      planContent: cacheInputsBefore.planContent,
      planConfirmedAbsent: cacheInputsBefore.planConfirmedAbsent,
      preferredBaseBranch: cacheInputsBefore.preferredBaseBranch,
      taskId,
      requireTests: cacheInputsBefore.requireTests,
      acceptanceCriteria: cacheInputsBefore.acceptanceCriteria,
      taskText: cacheInputsBefore.taskText,
    };
    // NOTE: Task 1583 — the advisory self-review runs beside the gate so it adds
    // no wall time; it never throws and never changes `ok` (self-verify-miss
    // counts misses after a machine-check pass, so `ok` stays machine-only).
    // Task 1587: the panel itself runs once per task; later jobs carry its findings.
    const selfReviewPromise: Promise<SelfReviewResult | undefined> = runSelfReviewForJob(
      taskId,
      worktreePath,
      cacheInputsBefore,
    ).catch(() => undefined);
    const environmentBefore = keyBefore ? await environmentAtStart() : null;
    const result = await withCommandEvidence(commands, () =>
      withCheckTimingLog(timing, () => runAutomatedVerification(worktreePath, verificationOptions)),
    );
    const selfReview = await selfReviewPromise;
    log.info(
      { taskId, runId, ok: result.ok, checks: result.checks.length },
      '[self-verification] gate run complete',
    );
    const markdown = renderVerificationMarkdown(result);
    const durationMs = Date.now() - startedAt;

    // Re-derived AFTER the gate ran (which can take minutes — the
    // runtime-smoke stage alone is ~130s) so an edit made WHILE verification
    // was running invalidates the result instead of recording a now-stale
    // pass. Re-fetched from the DB/workflow-file store, not just re-hashing
    // the SAME in-memory `cacheInputsBefore` object — a plan.md/acceptance
    // criteria/base-branch change mid-run would otherwise go undetected since
    // those variables never change on their own (task 897 supervisor
    // finding: rehashing unchanged in-memory values cannot detect concurrent
    // DB-side input changes).
    const cacheInputsAfter = await buildCacheInputs(taskId, worktreePath);
    const keyAfter = await computeVerificationCacheKey(cacheInputsAfter);
    const counts = countChecks(result.checks);
    // NOTE: Task 1583 (F2) — the gate's verdict and why the run is unconfirmed are
    // recorded in every branch; `ok` keeps its "confirmed verdict" meaning.
    const verdict = {
      machineChecksOk: result.ok,
      failedCheckNames: failedCheckNamesOf(result.checks),
    };
    if (!keyBefore || !keyAfter || keyBefore !== keyAfter) {
      outcome = { ok: false, unverifiable: true, ...counts };
      await recordJobFinish(taskId, runId, {
        status: 'completed',
        ok: false,
        unverifiable: true,
        unverifiableReason: !keyBefore || !keyAfter ? 'fingerprint_unavailable' : 'inputs_changed',
        ...verdict,
        summary:
          'Verification inputs changed or could not be identified; verification is unconfirmed.',
        markdown:
          '# Verification unconfirmed\nInputs changed or could not be identified during this run.\n\n' +
          markdown,
        durationMs,
        fingerprintAtFinish: keyAfter,
        commands,
        selfReview,
        checkTiming: snapshotCheckTiming(timing),
      });
      return result;
    }
    outcome = { ok: result.ok, unverifiable: false, ...counts };
    // A dependency or setting that moved during the run makes the pass unreusable.
    const environmentAfter = environmentBefore
      ? await computeEnvironmentId(taskId, worktreePath)
      : null;
    const unchanged = environmentBefore === environmentAfter;
    const recorded: VerificationJobOutcome = {
      status: 'completed',
      ok: result.ok,
      unverifiable: false,
      ...verdict,
      checks: result.checks,
      changedFiles: result.changedFiles,
      summary: result.summary,
      markdown,
      durationMs,
      fingerprintAtFinish: keyAfter,
      commands,
      selfReview,
      checkTiming: snapshotCheckTiming(timing),
      environmentId: unchanged ? environmentBefore : null,
      environmentParts: unchanged
        ? ((await environmentAtStart.parts?.().catch(() => null)) ?? undefined)
        : undefined,
      environmentMismatch: mismatch,
      // Start-time criteria: the claim template numbers what this run measured.
      acceptanceCriteria: cacheInputsBefore.acceptanceCriteria ?? [],
    };
    await recordJobFinish(taskId, runId, recorded);
    lease?.publish({ runId, result, recorded });
    return result;
  } catch (err) {
    log.warn({ err, taskId, runId }, '[self-verification] gate run failed');
    await recordJobFinish(taskId, runId, {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startedAt,
      commands,
      checkTiming: snapshotCheckTiming(timing),
    }).catch((finishErr) => {
      log.warn(
        { err: finishErr, taskId, runId },
        '[self-verification] failed to record job failure',
      );
    });
    return null;
  } finally {
    lease?.release();
    safeMark('finish', () =>
      getActivityStore().markFinished({ runId, taskId, worktreePath, ...outcome }),
    );
  }
}
