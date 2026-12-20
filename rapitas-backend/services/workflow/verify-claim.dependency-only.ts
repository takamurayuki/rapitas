/**
 * verify-claim.dependency-only
 *
 * The success-claim branch for a dependency-only change (task 2097): instead of
 * a measured test run it asks for the job's version check. Also chains the
 * three branches that need no test run. Not responsible for deciding that a
 * change is dependency-only or for checking versions: the job does both
 * (check-catalog/dependency-checks.ts) and this only reads the measurement.
 */
import type { MeasuredJob, VerifyClaim } from './verify-claim';
import { checkDocsOnlyClaim, type DocsOnlyOutcome } from './verify-claim.docs-only';
import { checkNoChangeClaim, type NoChangeOutcome } from './verify-claim.no-change';

const PROOFS = ['dependency-only', 'dependency-versions', 'dependency-no-named-tests'];

/**
 * Judge a success claim against a dependency-only job.
 *
 * Applies only when the mark, a passing version check and the no-named-test
 * proof are all there, and the test check says nothing ran without failing.
 * Anything else returns null so the test requirement is read as before.
 *
 * @param claim - The parsed success claim / 成功主張
 * @param job - The measured job / 実測
 * @returns null when not applicable, else accepted or a rejection / 判定
 */
export function checkDependencyOnlyClaim(claim: VerifyClaim, job: MeasuredJob): NoChangeOutcome {
  const checks = job.checks ?? [];
  const proven = PROOFS.every((name) => {
    const c = checks.find((x) => x.name === name);
    return c?.ran === true && c.ok === true && c.unverifiable !== true;
  });
  if (!proven) return null;
  const test = checks.find((c) => c.name === 'test');
  if (!test || test.ran !== false || test.ok !== true) return null;
  if (test.unverifiable || test.indeterminate) return null;

  const { ran, failed, passed } = claim.tests;
  if (ran !== false || failed !== 0 || passed !== null) {
    return {
      kind: 'reject',
      code: 'count-mismatch',
      message: `dependency-only job measured no test run; tests must be claimed as ${JSON.stringify({ ran: false, failed: 0, passed: null })}, claimed ${JSON.stringify(claim.tests)}`,
    };
  }
  return { kind: 'accepted' };
}

/**
 * The branches that accept a success claim without a test run, in order.
 *
 * @param claim - The parsed success claim / 成功主張
 * @param job - The measured job / 実測
 * @returns null when none applies / どれも当たらなければ null
 */
export function checkTestlessClaim(claim: VerifyClaim, job: MeasuredJob): DocsOnlyOutcome {
  return (
    checkDocsOnlyClaim(claim, job) ??
    checkNoChangeClaim(claim, job) ??
    checkDependencyOnlyClaim(claim, job)
  );
}
