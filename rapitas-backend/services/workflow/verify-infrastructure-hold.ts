/**
 * verify-infrastructure-hold
 *
 * Task 1890: decides that a verify.md which cannot be accepted has nothing for
 * the implementer to repair, because the measured job could not count the passed
 * tests. Pure: it neither writes the hold (verify-infrastructure-hold-write.ts)
 * nor accepts any report.
 */
import { parseVerifyClaim, type MeasuredVerification } from './verify-claim';
import { judgeClaimCriteria } from './verify-claim-criteria';
import { VERIFICATION_UNVERIFIABLE_HOLD_CAUSE } from './blocked-task-policy';

/** `metadata.holdKind` of the hold row, telling it from other unverifiable holds. */
export const VERIFY_INFRASTRUCTURE_HOLD_KIND = 'verify_test_count_unreadable';

/** Why the report is held instead of bounced. / 差し戻さず保留する根拠 */
export interface InfrastructureHold {
  /** `test` and any other check that could not run. / 読めなかった検査名 */
  checks: string[];
  reason: string;
}

/**
 * Decide whether a rejected report is an infrastructure hold. Anything unknown,
 * and anything the implementer could fix, returns null so the repair path runs.
 * The caller must already know the report was not accepted.
 *
 * @param content - verify.md body / verify.md 本文
 * @param measured - Job the claim cites / 申告が引く実測
 * @returns The hold, or null / 保留の根拠。当たらなければ null
 */
export function detectInfrastructureHold(
  content: string,
  measured: MeasuredVerification | undefined,
): InfrastructureHold | null {
  const parsed = parseVerifyClaim(content);
  const job = measured?.job;
  if (parsed.kind !== 'ok' || !job) return null;
  const { claim } = parsed;
  // A stale job says nothing about this report, so both ids must match exactly.
  if (job.runId !== claim.runId || job.revision !== claim.sha) return null;
  if (job.status !== 'completed' || job.unverifiable === true) return null;

  const test = job.checks?.find((c) => c.name === 'test');
  if (!test || test.errorCount !== 0) return null;
  const uncounted = test.ran === true && test.ok === true && test.passedCount === undefined;
  if (test.unverifiable !== true && !uncounted) return null;

  const others = (job.checks ?? []).filter((c) => c !== test);
  if (others.some((c) => !c.unverifiable && (c.ok === false || c.errorCount > 0))) return null;

  const criteria = judgeClaimCriteria(claim, job);
  if (criteria.kind !== 'ok' || criteria.unmet.length > 0) return null;

  const checks = [test, ...others.filter((c) => c.unverifiable)].map((c) => c.name);
  return {
    checks,
    reason: `検証の基盤の問題で保留しました: 検査 ${checks.join(', ')} の結果が未確定で、test の成功件数を読み取れませんでした（runId=${claim.runId}, sha=${claim.sha}）。実装への差し戻しではありません。手動の再試行が必要です。`,
  };
}

/**
 * Whether a transition row is a hold written for this reason.
 *
 * @param row - Cause and stored metadata of the row / 遷移行の cause と metadata
 * @returns True only for a readable infrastructure hold row / この保留の行なら true
 */
export function isVerifyInfrastructureHoldRow(row: {
  cause: string;
  metadata?: string | null;
}): boolean {
  if (row.cause !== VERIFICATION_UNVERIFIABLE_HOLD_CAUSE) return false;
  try {
    const metadata = JSON.parse(row.metadata ?? '') as { holdKind?: unknown } | null;
    return metadata?.holdKind === VERIFY_INFRASTRUCTURE_HOLD_KIND;
  } catch {
    // An unreadable row proves nothing, so the normal epilogue runs.
    return false;
  }
}
