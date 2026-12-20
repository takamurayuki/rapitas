/**
 * verify-claim.dependency-only.test
 *
 * The dependency-only success-claim branch (task 2097) on hand-built jobs, and
 * the verifier guidance that teaches it. The wiring to the real job is covered
 * by verify-claim.dependency-only.integration.test.
 */
import { describe, expect, test } from 'bun:test';
import { reconcileSuccessClaim, type MeasuredJob, type VerifyClaim } from './verify-claim';
import { buildRoleTexts } from './workflow-role-prompts';
import { buildWorkflowDisabledSection } from '../../routes/agents/execution/shared/instruction-workflow-disabled';
import { RUN, SHA } from '../../tests/helpers/verify-claim-fixtures';

type Check = NonNullable<MeasuredJob['checks']>[number];

const pass = (name: string, over: Partial<Check> = {}): Check => ({
  name,
  ran: true,
  ok: true,
  errorCount: 0,
  ...over,
});
const NOT_RUN = pass('test', { ran: false });
const MARK = pass('dependency-only');
const VERSIONS = pass('dependency-versions');
const NO_NAMES = pass('dependency-no-named-tests');
const CHECKS = [NOT_RUN, MARK, VERSIONS, NO_NAMES];

const claim = (tests: VerifyClaim['tests'] = { ran: false, failed: 0, passed: null }) =>
  ({ version: 1, overall: 'success', runId: RUN, sha: SHA, tests }) satisfies VerifyClaim;
const judge = (checks: Check[], tests?: VerifyClaim['tests']) =>
  reconcileSuccessClaim(claim(tests), { status: 'completed', ok: true, checks });
const TESTS_NOT_RUN = { kind: 'rejected', code: 'tests-not-run' } as const;

describe('a dependency-only job', () => {
  test('場面1: 版の検査が通れば、テストの実行の記録なしで受理する', () => {
    expect(judge(CHECKS)).toEqual({ kind: 'accepted' });
  });

  test('場面2: 版の検査が落ちたジョブは拒否する', () => {
    const failed = pass('dependency-versions', { ok: false, errorCount: 1 });
    expect(judge([NOT_RUN, MARK, failed, NO_NAMES])).toMatchObject(TESTS_NOT_RUN);
    expect(
      reconcileSuccessClaim(claim(), {
        status: 'completed',
        ok: false,
        checks: [NOT_RUN, MARK, failed, NO_NAMES],
      }),
    ).toMatchObject({ kind: 'rejected', code: 'job-not-ok' });
  });

  test('場面3: 版の検査の記録が無ければ tests-not-run', () => {
    expect(judge([NOT_RUN, MARK, NO_NAMES])).toMatchObject(TESTS_NOT_RUN);
  });

  test('場面4: 依存だけの印が無ければ tests-not-run', () => {
    expect(judge([NOT_RUN, VERSIONS, NO_NAMES])).toMatchObject(TESTS_NOT_RUN);
  });

  test('場面5: 計画がテストを名指ししていれば tests-not-run、通れば受理する', () => {
    expect(judge([NOT_RUN, MARK, VERSIONS])).toMatchObject(TESTS_NOT_RUN);
    const ran = pass('test', { passedCount: 2 });
    expect(judge([ran, MARK, VERSIONS], { ran: true, failed: 0, passed: 2 })).toEqual({
      kind: 'accepted',
    });
  });

  test.each<[string, Check[]]>([
    [
      '版の検査が走っていない',
      [NOT_RUN, MARK, pass('dependency-versions', { ran: false }), NO_NAMES],
    ],
    [
      '版の検査が未検証',
      [NOT_RUN, MARK, pass('dependency-versions', { unverifiable: true }), NO_NAMES],
    ],
    ['test の検査が無い', [MARK, VERSIONS, NO_NAMES]],
    ['test が拒まれた', [pass('test', { ran: false, ok: false }), MARK, VERSIONS, NO_NAMES]],
    ['test が未検証', [pass('test', { ran: false, unverifiable: true }), MARK, VERSIONS, NO_NAMES]],
    [
      'test が判定不能',
      [pass('test', { ran: false, indeterminate: true }), MARK, VERSIONS, NO_NAMES],
    ],
    ['test に失敗がある', [pass('test', { ran: false, errorCount: 1 }), MARK, VERSIONS, NO_NAMES]],
  ])('%s場合は免除しない', (_label, checks) => {
    expect(judge(checks).kind).toBe('rejected');
  });

  test.each<VerifyClaim['tests']>([
    { ran: true, failed: 0, passed: null },
    { ran: false, failed: 1, passed: null },
    { ran: false, failed: 0, passed: 0 },
  ])('件数の主張 %j は count-mismatch', (tests) => {
    expect(judge(CHECKS, tests)).toMatchObject({ kind: 'rejected', code: 'count-mismatch' });
  });

  test('検査の順序が違っても受理する', () => {
    expect(judge([...CHECKS].reverse())).toEqual({ kind: 'accepted' });
  });
});

const PROOF_NAMES = ['dependency-only', 'dependency-versions', 'dependency-no-named-tests'];

test('検証役の日英の指示に依存だけの例外が入る', () => {
  const task = { title: 't', description: 'd' };
  for (const language of ['ja', 'en'] as const) {
    const text = buildRoleTexts(1, task, language).verifier.instruction;
    for (const name of PROOF_NAMES) expect(text).toContain(name);
  }
});

test('ワークフロー無効の指示に依存だけの例外が入る', () => {
  const text = buildWorkflowDisabledSection(1);
  for (const name of PROOF_NAMES) expect(text).toContain(name);
});
