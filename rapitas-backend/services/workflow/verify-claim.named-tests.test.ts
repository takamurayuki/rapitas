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
import { makeNamedTestRepo, useUntrackedSpawn } from './claim-repo.test-support';

// The runtime-smoke stage is not what this test is about; the rest runs for real.
mock.module('../agents/verification/runtime-verification-stage', () => ({
  runRuntimeVerificationStage: async () => null,
}));
await useUntrackedSpawn();
const { runAutomatedVerification } = await import('../agents/verification/automated-verifier');

// The tests only read the repository, so they run concurrently (`--max-concurrency`).
const LIMIT_MS = 240000;

describe('an empty diff with named tests (task 1699, measured for real)', () => {
  let root: string;
  let cleanup: () => void;
  // The default 5s hook limit is shorter than the setup's git spawns on a loaded host.
  beforeAll(() => void ({ root, cleanup } = makeNamedTestRepo()), 60000);
  afterAll(() => cleanup());

  const measuredFrom = async (text: string): Promise<MeasuredVerification> => {
    const r = await runAutomatedVerification(root, { planContent: text });
    return job({ ok: r.ok, unverifiable: r.unverifiable, checks: r.checks });
  };

  test.concurrent(
    'a passing named test backs the success claim with the measured counts',
    async () => {
      const measured = await measuredFrom('t/ok.test.cjs');
      expect(measured.job?.checks.find((c) => c.name === 'test')).toMatchObject({
        ran: true,
        passedCount: 2,
        failedCount: 0,
        exitCode: 0,
      });
      const tests = { ran: true, failed: 0, passed: 2 };
      expect(validateVerify(report(claimBlock({ tests }), 'x'), undefined, measured).ok).toBe(true);
    },
    LIMIT_MS,
  );

  test.concurrent(
    'a failing named test cannot back a success claim',
    async () => {
      const measured = await measuredFrom('t/bad.test.cjs');
      const r = validateVerify(
        report(claimBlock({ tests: { ran: true, failed: 0, passed: 0 } }), 'x'),
        undefined,
        measured,
      );
      expect(r.ok).toBe(false);
      expect(r.summary).toContain('job-not-ok');
    },
    LIMIT_MS,
  );

  test.concurrent(
    'one missing name among passing ones cannot back a success claim',
    async () => {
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
    },
    LIMIT_MS,
  );

  test.concurrent.each([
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
    LIMIT_MS,
  );

  test.concurrent(
    'with no named test the claim still needs a measurement (unchanged)',
    async () => {
      const claim = claimBlock({ tests: { ran: false, failed: 0, passed: null } });
      const r = validateVerify(report(claim, 'x'), undefined, await measuredFrom('なし'));
      expect(r.ok).toBe(false);
      expect(r.summary).toContain('tests-not-run');
    },
    LIMIT_MS,
  );
});
