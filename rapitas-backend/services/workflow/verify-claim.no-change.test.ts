/**
 * verify-claim.no-change.test
 *
 * The boundaries of the no-change success-claim branch, on hand-built jobs. The
 * wiring to the real job is covered by verify-claim.no-change.integration.test.
 */
import { describe, expect, test } from 'bun:test';
import { checkNoChangeClaim } from './verify-claim.no-change';
import { checkVerifyClaim, type MeasuredJob, type VerifyClaim } from './verify-claim';
import {
  claimBlock,
  job,
  RUN,
  SHA,
  ACCEPTED_WITHOUT_SNAPSHOT,
} from '../../tests/helpers/verify-claim-fixtures';

type Check = NonNullable<MeasuredJob['checks']>[number];

const pass = (name: string, over: Partial<Check> = {}): Check => ({
  name,
  ran: true,
  ok: true,
  errorCount: 0,
  ...over,
});
const MARK = pass('no-change');
const NO_NAMES = pass('no-change-no-named-tests');
const NOT_RUN = pass('test', { ran: false });
const CHECKS = [NOT_RUN, MARK, NO_NAMES];

const claim = (tests: VerifyClaim['tests'] = { ran: false, failed: 0, passed: null }) =>
  ({ version: 1, overall: 'success', runId: RUN, sha: SHA, tests }) satisfies VerifyClaim;
const judge = (checks: Check[]) => checkNoChangeClaim(claim(), { status: 'completed', checks });

describe('checkNoChangeClaim', () => {
  test('accepts a not-run claim when both proofs are there', () => {
    expect(judge(CHECKS)).toEqual({ kind: 'accepted' });
  });

  test.each<[string, Check[]]>([
    ['no checks at all', []],
    ['only the no-change mark', [NOT_RUN, MARK]],
    ['only the no-named-tests proof', [NOT_RUN, NO_NAMES]],
    ['a proof that did not run', [NOT_RUN, pass('no-change', { ran: false }), NO_NAMES]],
    ['a failed proof', [NOT_RUN, MARK, pass('no-change-no-named-tests', { ok: false })]],
    ['no test check', [MARK, NO_NAMES]],
    ['a test that ran', [pass('test'), MARK, NO_NAMES]],
    ['a refused test', [pass('test', { ran: false, ok: false }), MARK, NO_NAMES]],
    ['an unverifiable test', [pass('test', { ran: false, unverifiable: true }), MARK, NO_NAMES]],
    ['an indeterminate test', [pass('test', { ran: false, indeterminate: true }), MARK, NO_NAMES]],
  ])('does not apply with %s', (_label, checks) => {
    expect(judge(checks)).toBeNull();
  });

  test.each<VerifyClaim['tests']>([
    { ran: true, failed: 0, passed: null },
    { ran: false, failed: 1, passed: null },
    { ran: false, failed: 0, passed: 0 },
  ])('rejects the counts %j', (tests) => {
    expect(checkNoChangeClaim(claim(tests), { status: 'completed', checks: CHECKS })).toMatchObject(
      { kind: 'reject', code: 'count-mismatch' },
    );
  });

  test('the earlier job conditions still come first', () => {
    const notRun = claimBlock({ tests: { ran: false, failed: 0, passed: null } });
    const measured = job({ checks: CHECKS, runId: RUN });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(checkVerifyClaim(notRun, measured)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
    }
    expect(checkVerifyClaim(notRun, job({ checks: CHECKS, runId: 'another-run' }))).toMatchObject({
      code: 'run-id-mismatch',
    });
    expect(checkVerifyClaim(notRun, job({ checks: CHECKS, revision: 'deadbeef' }))).toMatchObject({
      code: 'sha-mismatch',
    });
    expect(checkVerifyClaim(notRun, job({ checks: CHECKS, ok: false }))).toMatchObject({
      code: 'job-not-ok',
    });
    expect(checkVerifyClaim(notRun, job({ checks: CHECKS, status: 'running' }))).toMatchObject({
      code: 'job-not-completed',
    });
  });
});
