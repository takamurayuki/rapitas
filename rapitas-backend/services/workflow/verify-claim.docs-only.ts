/**
 * verify-claim.docs-only
 *
 * The success-claim branch for a change whose files are all documentation
 * (task 1713): instead of a measured test run it asks for the docs checks the
 * job carried (docs-only mark, docs-style, docs-drift), each run AND passing.
 * A check the project has no script for (`noMeans`, task 2036) is replaced by a
 * passing run of the existing tests.
 * Not responsible for deciding that a change is docs-only or that a script is
 * absent: the job does that and this only reads the measurement.
 */
import { docsAbsentReason } from '../agents/verification/verification-check-types';
import type { MeasuredJob, VerifyClaim } from './verify-claim';

/** Docs checks that must each have run and passed, besides the docs-only mark. */
const REQUIRED_DOCS_CHECKS = ['docs-style', 'docs-drift'] as const;

/** Outcome of the docs branch; null means the branch does not apply. / 文書分岐の結果 */
export type DocsOnlyOutcome =
  | null
  | { kind: 'accepted' }
  | { kind: 'reject'; code: 'docs-checks-not-run' | 'count-mismatch'; message: string };

type Check = NonNullable<MeasuredJob['checks']>[number];

const passed = (c: Check | undefined) =>
  c?.ran === true && c.ok === true && c.unverifiable !== true;

/** Required docs checks the project has no means to run; empty unless the job is docs-only. */
function checksWithoutMeans(job: MeasuredJob): string[] {
  const checks = job.checks ?? [];
  if (!passed(checks.find((c) => c.name === 'docs-only'))) return [];
  return REQUIRED_DOCS_CHECKS.filter((name) => checks.find((c) => c.name === name)?.noMeans);
}

/**
 * The reason to append to a rejection of a job whose project lacks a docs check.
 *
 * @param job - The measured job / 実測
 * @returns The sentence with a leading separator, or '' / 理由文。該当しなければ空
 */
export function existingTestsNote(job: MeasuredJob): string {
  const absent = checksWithoutMeans(job);
  return absent.length ? `; ${docsAbsentReason(absent)}` : '';
}

/** Null hands the claim to the ordinary count matching once the extra evidence holds. */
function judgeWithoutMeans(
  claim: VerifyClaim,
  job: MeasuredJob,
  absent: string[],
): DocsOnlyOutcome {
  const find = (name: string) => job.checks?.find((c) => c.name === name);
  const missing = REQUIRED_DOCS_CHECKS.filter((n) => !absent.includes(n) && !passed(find(n)));
  const test = find('test');
  const suiteOk = passed(test) && !test?.indeterminate && (test?.passedCount ?? 0) > 0;
  if (missing.length === 0 && suiteOk) return null;
  const needs = missing.length ? `${missing.join(' and ')} must have run and passed; ` : '';
  return {
    kind: 'reject',
    code: 'docs-checks-not-run',
    message: `job ${claim.runId}: ${needs}${docsAbsentReason(absent)}`,
  };
}

/**
 * Judge a success claim against a docs-only job.
 *
 * Applies only when the job proves BOTH that the change is documentation only
 * and that no test is named, and its test check says nothing ran without
 * failing. Anything else (a code change, a named test, a job saved before the
 * proof existed) returns null so the test requirement is read as before.
 *
 * @param claim - The parsed success claim / 成功主張
 * @param job - The measured job / 実測
 * @returns null when not applicable, else accepted or a rejection / 判定
 */
export function checkDocsOnlyClaim(claim: VerifyClaim, job: MeasuredJob): DocsOnlyOutcome {
  const absent = checksWithoutMeans(job);
  if (absent.length > 0) return judgeWithoutMeans(claim, job, absent);
  const checks = job.checks ?? [];
  const proven = ['docs-only', 'docs-no-named-tests'].every((name) => {
    const c = checks.find((x) => x.name === name);
    return c?.ran === true && c.ok === true;
  });
  if (!proven) return null;
  // A missing test check is not "ran=false", and a refused run (ok=false) is not excused.
  const test = checks.find((c) => c.name === 'test');
  if (!test || test.ran !== false || test.ok !== true || test.unverifiable) return null;

  // Each required check must have run and passed; a skipped check passes the job
  // (ok=true) but proves nothing, so ran is read as well as ok.
  const missing = REQUIRED_DOCS_CHECKS.filter((name) => {
    const c = checks.find((x) => x.name === name);
    return !c || c.ran !== true || c.ok !== true || c.unverifiable === true;
  });
  if (missing.length > 0) {
    return {
      kind: 'reject',
      code: 'docs-checks-not-run',
      message: `job ${claim.runId} changes documentation only, so ${missing.join(' and ')} must have run and passed; re-run self-verification and fix the docs`,
    };
  }
  const { ran, failed, passed } = claim.tests;
  if (ran !== false || failed !== 0 || passed !== null) {
    return {
      kind: 'reject',
      code: 'count-mismatch',
      message: `documentation-only job measured no test run; tests must be claimed as ${JSON.stringify({ ran: false, failed: 0, passed: null })}, claimed ${JSON.stringify(claim.tests)}`,
    };
  }
  return { kind: 'accepted' };
}
