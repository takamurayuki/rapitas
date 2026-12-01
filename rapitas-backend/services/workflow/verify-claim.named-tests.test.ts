/**
 * verify-claim.named-tests.test
 *
 * An empty diff with named tests (task 1699), measured for real: the named
 * tests run through runAutomatedVerification (no testProject or triage mock)
 * and the measurement is handed to validateVerify / checkVerifyClaim.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { validateVerify } from './phase-output-validator';
import { checkVerifyClaim, type MeasuredVerification } from './verify-claim';
import { claimBlock, report, job } from '../../tests/helpers/verify-claim-fixtures';
import { makeNamedTestRepo } from './verify-claim.test-support';

// The runtime-smoke stage is not what this test is about; the rest runs for real.
mock.module('../agents/verification/runtime-verification-stage', () => ({
  runRuntimeVerificationStage: async () => null,
}));
const { runAutomatedVerification } = await import('../agents/verification/automated-verifier');

describe('an empty diff with named tests (task 1699, measured for real)', () => {
  let root: string;
  let cleanup: () => void;
  beforeAll(() => ({ root, cleanup } = makeNamedTestRepo()));
  afterAll(() => cleanup());

  const measuredFrom = async (text: string): Promise<MeasuredVerification> => {
    const r = await runAutomatedVerification(root, { planContent: text });
    return job({ ok: r.ok, unverifiable: r.unverifiable, checks: r.checks });
  };

  test('a passing named test backs the success claim with the measured counts', async () => {
    const measured = await measuredFrom('t/ok.test.cjs');
    expect(measured.job?.checks.find((c) => c.name === 'test')).toMatchObject({
      ran: true,
      passedCount: 2,
      failedCount: 0,
      exitCode: 0,
    });
    const tests = { ran: true, failed: 0, passed: 2 };
    expect(validateVerify(report(claimBlock({ tests }), 'x'), undefined, measured).ok).toBe(true);
  }, 60000);

  test('a failing named test cannot back a success claim', async () => {
    const measured = await measuredFrom('t/bad.test.cjs');
    const r = validateVerify(
      report(claimBlock({ tests: { ran: true, failed: 0, passed: 0 } }), 'x'),
      undefined,
      measured,
    );
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('job-not-ok');
  }, 60000);

  test('one missing name among passing ones cannot back a success claim', async () => {
    const measured = await measuredFrom('`t/ok.test.cjs` と `t/nope.test.cjs`');
    const t = measured.job?.checks.find((c) => c.name === 'test');
    expect(t?.passedCount).toBeUndefined();
    for (const passed of [0, 2]) {
      const claim = claimBlock({ tests: { ran: true, failed: 0, passed } });
      expect(checkVerifyClaim(report(claim, 'x'), measured).kind).toBe('rejected');
    }
    const r = validateVerify(report(claimBlock(), 'x'), undefined, measured);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('job-not-ok');
  }, 60000);

  test.each([
    ['Japanese inside backticks', '`t/badあok.test.cjs` を確認'],
    ['half-width katakana in prose', 't/badｱok.test.cjs を確認'],
    ['a comma, naming an existing failing file', 't/bad,ok.test.cjs を確認'],
  ])(
    'a name with %s is not shortened to another passing file',
    async (_l, text) => {
      const measured = await measuredFrom(text);
      const t = measured.job?.checks.find((c) => c.name === 'test');
      expect(t).toMatchObject({ ran: false, ok: false });
      const claim = claimBlock({ tests: { ran: true, failed: 0, passed: 2 } });
      expect(checkVerifyClaim(report(claim, 'x'), measured).kind).toBe('rejected');
    },
    60000,
  );

  test('with no named test the claim still needs a measurement (unchanged)', async () => {
    const claim = claimBlock({ tests: { ran: false, failed: 0, passed: null } });
    const r = validateVerify(report(claim, 'x'), undefined, await measuredFrom('なし'));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('tests-not-run');
  }, 60000);
});
