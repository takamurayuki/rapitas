/**
 * verify-claim.docs-only.test
 *
 * A change whose files are all documentation (and names no test) carries
 * docs-only / docs-style / docs-drift checks instead of a test run (task 1713).
 * A success claim is accepted on those and rejected when any is missing, not
 * run or failing; a job without the docs-only mark keeps the test requirement.
 */
import { describe, expect, test } from 'bun:test';
import { checkVerifyClaim, type MeasuredJob, type MeasuredVerification } from './verify-claim';
import {
  claimBlock,
  job as codeJob,
  ACCEPTED_WITHOUT_SNAPSHOT,
} from '../../tests/helpers/verify-claim-fixtures';

type Check = NonNullable<MeasuredJob['checks']>[number];

const docsOnly: Check = { name: 'docs-only', ran: true, ok: true, errorCount: 0 };
const docsStyle: Check = { name: 'docs-style', ran: true, ok: true, errorCount: 0 };
const docsDrift: Check = { name: 'docs-drift', ran: true, ok: true, errorCount: 0 };
const noTest: Check = { name: 'test', ran: false, ok: true, errorCount: 0 };

const noNamed: Check = { name: 'docs-no-named-tests', ran: true, ok: true, errorCount: 0 };

/** A docs-only job with the no-named-test proof: the test did not run, the docs checks did. */
function docsJob(checks: Check[] = [noTest, docsDrift, docsOnly, docsStyle]): MeasuredVerification {
  return codeJob({ checks: [...checks, noNamed] });
}

const docsClaim = (tests = { ran: false, failed: 0, passed: null as number | null }) =>
  claimBlock({ tests });

const verdictOf = (measured: MeasuredVerification, claim = docsClaim()) =>
  checkVerifyClaim(claim, measured);

describe('docs-only success claim (AC1)', () => {
  test('is accepted when docs-only, docs-style and docs-drift ran and passed', () => {
    expect(verdictOf(docsJob())).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
  });

  test('a job with no test check at all is not read as "the test did not run"', () => {
    const v = verdictOf(docsJob([docsDrift, docsOnly, docsStyle]));
    expect(v).toMatchObject({ kind: 'rejected', code: 'tests-not-run' });
  });

  test('a failed test check that did not run is not excused', () => {
    const refused = { ...noTest, ok: false, errorCount: 1 };
    const v = verdictOf(docsJob([refused, docsDrift, docsOnly, docsStyle]));
    expect(v).toMatchObject({ kind: 'rejected', code: 'tests-not-run' });
  });

  test('without the docs branch the same job was rejected as tests-not-run (RED baseline)', () => {
    // Same job minus the docs-only mark = the pre-change shape: nothing to excuse the missing run.
    const v = verdictOf(docsJob([noTest, docsDrift, docsStyle]));
    expect(v).toMatchObject({ kind: 'rejected', code: 'tests-not-run' });
  });
});

describe('docs-only success claim is refused without the docs checks (AC2)', () => {
  test.each([
    ['docs-style missing', [noTest, docsDrift, docsOnly]],
    ['docs-style not run', [noTest, docsDrift, docsOnly, { ...docsStyle, ran: false }]],
    [
      'docs-style failing',
      [noTest, docsDrift, docsOnly, { ...docsStyle, ok: false, errorCount: 1 }],
    ],
    ['docs-drift missing', [noTest, docsOnly, docsStyle]],
    ['docs-drift not run', [noTest, { ...docsDrift, ran: false }, docsOnly, docsStyle]],
    [
      'docs-drift failing',
      [noTest, { ...docsDrift, ok: false, errorCount: 2 }, docsOnly, docsStyle],
    ],
    [
      'docs-style unverifiable',
      [noTest, docsDrift, docsOnly, { ...docsStyle, unverifiable: true }],
    ],
  ] as Array<[string, Check[]]>)('%s', (_label, checks) => {
    const v = verdictOf(docsJob(checks));
    expect(v).toMatchObject({ kind: 'rejected', code: 'docs-checks-not-run' });
  });

  test('the message names the check that is missing', () => {
    const v = verdictOf(docsJob([noTest, docsDrift, docsOnly]));
    expect(v.kind === 'rejected' && v.message).toContain('docs-style');
  });

  test.each([
    ['tests.ran claimed true', { ran: true, failed: 0, passed: 42 }],
    ['a pass count claimed', { ran: false, failed: 0, passed: 3 }],
    ['failures claimed', { ran: false, failed: 1, passed: null }],
  ])('a claim that disagrees with the measured shape is a count-mismatch: %s', (_l, tests) => {
    expect(verdictOf(docsJob(), claimBlock({ tests }))).toMatchObject({
      kind: 'rejected',
      code: 'count-mismatch',
    });
  });

  test('a failed job is still job-not-ok, before the docs branch', () => {
    const measured = codeJob({ ok: false, checks: [noTest, docsDrift, docsOnly, docsStyle] });
    expect(verdictOf(measured)).toMatchObject({ kind: 'rejected', code: 'job-not-ok' });
  });

  test('sha and runId are still checked', () => {
    expect(
      verdictOf(codeJob({ revision: 'ffff', checks: [docsOnly, docsStyle, docsDrift] })),
    ).toMatchObject({
      code: 'sha-mismatch',
    });
  });
});

describe('a change that includes code keeps the test requirement (AC3)', () => {
  test('no docs-only mark and no test run: tests-not-run as before', () => {
    const measured = codeJob({ checks: [noTest, docsDrift, docsStyle] });
    expect(verdictOf(measured)).toMatchObject({ kind: 'rejected', code: 'tests-not-run' });
  });

  test('docs checks passing do not excuse a code change that ran no tests', () => {
    const measured = codeJob({ checks: [noTest, docsDrift] });
    expect(verdictOf(measured)).toMatchObject({ kind: 'rejected', code: 'tests-not-run' });
  });

  test('a docs-only mark that did not run is no mark: the test requirement stays', () => {
    const measured = codeJob({
      checks: [noTest, docsDrift, { ...docsOnly, ran: false }, docsStyle],
    });
    expect(verdictOf(measured)).toMatchObject({ kind: 'rejected', code: 'tests-not-run' });
  });

  test('passing tests with a measured count are accepted as before', () => {
    expect(checkVerifyClaim(claimBlock(), codeJob())).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
  });

  test('a docs-only mark does not skip a test that really ran: its counts are read', () => {
    const ran: Check = { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 5 };
    const measured = codeJob({ checks: [ran, docsOnly, docsStyle, docsDrift] });
    expect(
      checkVerifyClaim(claimBlock({ tests: { ran: true, failed: 0, passed: 5 } }), measured),
    ).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
    // Claiming ran=false against a measured run is still a mismatch.
    expect(verdictOf(measured)).toMatchObject({ code: 'count-mismatch' });
  });

  test('a failure claim is reconciled exactly as before', () => {
    const claim = claimBlock({
      overall: 'failure',
      tests: { ran: false, failed: 0, passed: null },
    });
    expect(checkVerifyClaim(claim, docsJob())).toMatchObject({ kind: 'failure-claim' });
  });
});

describe('legacy-docs-marker-without-named-proof-is-rejected', () => {
  test.each([
    ['missing (a job saved before this check existed)', []],
    ['not run', [{ ...noNamed, ran: false }]],
    ['failing', [{ ...noNamed, ok: false }]],
  ] as Array<[string, Check[]]>)('the no-named-test proof is %s', (_label, proof) => {
    const measured = codeJob({ checks: [noTest, docsDrift, docsOnly, docsStyle, ...proof] });
    expect(verdictOf(measured)).toMatchObject({ kind: 'rejected', code: 'tests-not-run' });
  });
});

describe('a project without the documentation checks', () => {
  const REASON = 'このプロジェクトには文書の検査が無いので、既存のテストの実行が要る';
  const noStyle: Check = { ...docsStyle, ran: false, noMeans: true };
  const noDrift: Check = { ...docsDrift, ran: false, noMeans: true };
  const suite: Check = { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 5 };
  // NOTE: no docs-no-named-tests mark: the branch must not depend on it.
  const absentJob = (checks: Check[], over: Partial<MeasuredJob> = {}) =>
    codeJob({ checks: [docsOnly, ...checks], ...over });
  const passing = (passed: number) => claimBlock({ tests: { ran: true, failed: 0, passed } });

  test('文書検査の無いプロジェクトは一式の通過で受理する（判定）', () => {
    const v = checkVerifyClaim(passing(5), absentJob([suite, noStyle, noDrift]));
    expect(v).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
  });

  test('通過1件は受理する', () => {
    const one = { ...suite, passedCount: 1 };
    const v = checkVerifyClaim(passing(1), absentJob([one, noStyle, noDrift]));
    expect(v).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
  });

  test.each([
    ['not run', { ...noTest }],
    ['unverifiable', { ...suite, unverifiable: true }],
    ['indeterminate', { ...suite, indeterminate: true }],
    ['zero passed', { ...suite, passedCount: 0 }],
    ['no count', { ...suite, passedCount: undefined }],
  ] as Array<[string, Check]>)(
    '一式が未実行・失敗・検証不能・0件なら理由つきで差し戻す: %s',
    (_label, check) => {
      const v = checkVerifyClaim(passing(0), absentJob([check, noStyle, noDrift]));
      expect(v).toMatchObject({ kind: 'rejected', code: 'docs-checks-not-run' });
      expect(v.kind === 'rejected' && v.message).toContain(REASON);
    },
  );

  test.each([
    ['failed', { ok: false }],
    ['unverifiable', { unverifiable: true }],
  ])('一式が未実行・失敗・検証不能・0件なら理由つきで差し戻す: job %s', (_label, over) => {
    const red = { ...suite, ok: false, errorCount: 1 };
    const v = checkVerifyClaim(passing(5), absentJob([red, noStyle, noDrift], over));
    expect(v).toMatchObject({ kind: 'rejected', code: 'job-not-ok' });
    expect(v.kind === 'rejected' && v.message).toContain(REASON);
  });

  test('a failed job with the docs checks available carries no such reason', () => {
    const measured = codeJob({ ok: false, checks: [docsOnly, noTest, docsDrift, docsStyle] });
    const v = checkVerifyClaim(docsClaim(), measured);
    expect(v.kind === 'rejected' && v.message).not.toContain(REASON);
  });

  test('不在でもtestsの件数を照合する', () => {
    const v = checkVerifyClaim(passing(4), absentJob([suite, noStyle, noDrift]));
    expect(v).toMatchObject({ kind: 'rejected', code: 'count-mismatch' });
  });

  test('docs-styleだけある場合は両方の通過を求める', () => {
    const ok = checkVerifyClaim(passing(5), absentJob([suite, docsStyle, noDrift]));
    expect(ok).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
    for (const style of [
      { ...docsStyle, ran: false },
      { ...docsStyle, ok: false, errorCount: 1 },
      { ...docsStyle, unverifiable: true },
    ]) {
      const v = checkVerifyClaim(passing(5), absentJob([suite, style, noDrift]));
      expect(v).toMatchObject({ kind: 'rejected', code: 'docs-checks-not-run' });
    }
    const untested = checkVerifyClaim(docsClaim(), absentJob([noTest, docsStyle, noDrift]));
    expect(untested).toMatchObject({ kind: 'rejected', code: 'docs-checks-not-run' });
  });

  test('drift-onlyでも両方の通過を求める', () => {
    const ok = checkVerifyClaim(passing(5), absentJob([suite, noStyle, docsDrift]));
    expect(ok).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
    const notRun = { ...docsDrift, ran: false };
    const v = checkVerifyClaim(passing(5), absentJob([suite, noStyle, notRun]));
    expect(v).toMatchObject({ kind: 'rejected', code: 'docs-checks-not-run' });
    const untested = checkVerifyClaim(docsClaim(), absentJob([noTest, noStyle, docsDrift]));
    expect(untested).toMatchObject({ kind: 'rejected', code: 'docs-checks-not-run' });
  });
});
