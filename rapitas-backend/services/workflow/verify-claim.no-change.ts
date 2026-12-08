/**
 * verify-claim.no-change
 *
 * The success-claim branch for a job that proved there was nothing to change
 * (task 1781): the plan declares no file and the diff is empty, so no test run
 * is asked for. Not responsible for deciding either fact: the job does that
 * (check-catalog/no-change-checks.ts) and this only reads the measurement.
 */
import type { MeasuredJob, VerifyClaim } from './verify-claim';

/** Outcome of the no-change branch; null means it does not apply. / 変更0件分岐の結果 */
export type NoChangeOutcome =
  | null
  | { kind: 'accepted' }
  | { kind: 'reject'; code: 'count-mismatch'; message: string };

/**
 * Judge a success claim against a no-change job.
 *
 * Applies only when the job proves BOTH no change and no named test, and its
 * test check says nothing ran without failing. Anything else returns null so
 * the test requirement is read as before.
 *
 * @param claim - The parsed success claim / 成功主張
 * @param job - The measured job / 実測
 * @returns null when not applicable, else accepted or a rejection / 判定
 */
export function checkNoChangeClaim(claim: VerifyClaim, job: MeasuredJob): NoChangeOutcome {
  const checks = job.checks ?? [];
  const proven = ['no-change', 'no-change-no-named-tests'].every((name) => {
    const c = checks.find((x) => x.name === name);
    return c?.ran === true && c.ok === true;
  });
  if (!proven) return null;
  // A missing test check is not "ran=false", and a refused or unread run is not excused.
  const test = checks.find((c) => c.name === 'test');
  if (!test || test.ran !== false || test.ok !== true) return null;
  if (test.unverifiable || test.indeterminate) return null;

  const { ran, failed, passed } = claim.tests;
  if (ran !== false || failed !== 0 || passed !== null) {
    return {
      kind: 'reject',
      code: 'count-mismatch',
      message: `no-change job measured no test run; tests must be claimed as ${JSON.stringify({ ran: false, failed: 0, passed: null })}, claimed ${JSON.stringify(claim.tests)}`,
    };
  }
  return { kind: 'accepted' };
}
