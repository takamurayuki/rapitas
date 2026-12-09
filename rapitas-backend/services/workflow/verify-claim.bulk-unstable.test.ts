/**
 * verify-claim.bulk-unstable.test
 *
 * Task 1890: what a verifier may claim for each shape of the `test` check, and
 * which rejections are an infrastructure hold instead of a repair. The check is
 * built by the producer (buildTriagedTestCheck) wherever the producer can make
 * the shape.
 */
import { describe, expect, test } from 'bun:test';
import { buildTriagedTestCheck } from '../agents/verification/test-triage-report';
import { validateVerify } from './phase-output-validator';
import type { MeasuredJob } from './verify-claim';
import { buildRoleTexts } from './workflow-role-prompts';

type Check = NonNullable<MeasuredJob['checks']>[number];
type Tests = { ran: boolean; failed: number; passed: number | null };

const RUN = 'run-1890';
const SHA = 'abc1234';
const RAW = ['a.test.ts failed under load'];

const triaged = (
  triage: Parameters<typeof buildTriagedTestCheck>[0]['triage'],
  rawFailures: string[] = RAW,
) =>
  buildTriagedTestCheck({
    triage,
    scopedFiles: ['a.test.ts', 'b.test.ts'],
    rawFailures,
    commandCount: 1,
    maxDetailChars: 2000,
    bulkExitCode: 3,
  });

const unreadable = () =>
  triaged({ preExisting: [], newFailures: [], unreadableReason: 'broken report' });
const uncounted: Check = { name: 'test', ran: true, ok: true, errorCount: 0 };
const passing: Check = { ...uncounted, passedCount: 12 };

const job = (checks: Check[], over: Partial<MeasuredJob> = {}): MeasuredJob => ({
  runId: RUN,
  revision: SHA,
  status: 'completed',
  ok: checks.every((c) => c.ok !== false),
  unverifiable: false,
  checks,
  ...over,
});

const testsOf = (check: Check | undefined): Tests => ({
  ran: check?.ran ?? false,
  failed: check?.errorCount ?? 0,
  passed: check?.passedCount ?? null,
});

const report = (overall: 'success' | 'failure', tests: Tests, criteria: unknown = []) =>
  [
    '## 検証結果サマリ',
    '## テスト結果',
    '## チェックリスト',
    '```json:verify-claim',
    JSON.stringify({ version: 1, overall, runId: RUN, sha: SHA, tests, criteria }),
    '```',
  ].join('\n');

/** The verdict of the report a verifier would write for `measured`. */
const judge = (
  overall: 'success' | 'failure',
  measured: MeasuredJob,
  criteria: unknown = [],
  tests = testsOf(measured.checks?.find((c) => c.name === 'test')),
) => validateVerify(report(overall, tests, criteria), undefined, { job: measured });

describe('境界の表: 検証役の成功の主張', () => {
  test('表1 一括通過は成功を主張できる', () => {
    expect(judge('success', job([passing])).ok).toBe(true);
  });

  test('表2 一括不安定でも成功を主張できる', () => {
    const check = triaged({ preExisting: [], newFailures: [], passedCount: 308 });
    expect(check.bulkRun?.unstable).toBe(true);
    for (const key of ['gateMessage', 'fixHint', 'exitCode']) expect(check).not.toHaveProperty(key);
    expect(judge('success', job([check])).ok).toBe(true);
  });

  test('表3 既存の失敗を除いて成功を主張できる', () => {
    const check = triaged({ preExisting: ['a.test.ts'], newFailures: [], passedCount: 5 });
    expect(judge('success', job([check])).ok).toBe(true);
  });

  test('表4 新しい失敗は保留せず差し戻す', () => {
    const measured = job([triaged({ preExisting: [], newFailures: ['b.test.ts'] })]);
    for (const overall of ['success', 'failure'] as const) {
      const result = judge(overall, measured);
      expect(result.ok).toBe(false);
      expect(result.severity).toBeGreaterThanOrEqual(80);
      expect(result.infrastructureHold).toBeUndefined();
    }
  });

  test('表5 件数を読めない検査は保留する', () => {
    const measured = job([unreadable()]);
    expect(measured.checks?.[0].unverifiable).toBe(true);
    for (const overall of ['success', 'failure'] as const) {
      const result = judge(overall, measured);
      expect(result.ok).toBe(false);
      expect(result.severity).toBe(80);
      expect(result.infrastructureHold).toEqual({ checks: ['test'] });
      for (const part of ['検証の基盤の問題', 'test', RUN, SHA, '手動の再試行']) {
        expect(result.summary).toContain(part);
      }
    }
  });
});

describe('保留の条件', () => {
  const held = (measured: MeasuredJob, criteria?: unknown) =>
    (['success', 'failure'] as const).map(
      (overall) => judge(overall, measured, criteria).infrastructureHold,
    );
  const none = [undefined, undefined];

  test('件数なしの合格検査は保留する', () => {
    const both = [{ checks: ['test'] }, { checks: ['test'] }];
    expect(held(job([uncounted]))).toEqual(both);
    const indeterminate = triaged(null);
    expect(indeterminate.indeterminate).toBe(true);
    expect(held(job([indeterminate]))).toEqual(both);
  });

  test('実測が欠ける場合は保留しない', () => {
    const content = report('success', testsOf(undefined));
    for (const measured of [undefined, { job: null }]) {
      expect(validateVerify(content, undefined, measured).infrastructureHold).toBeUndefined();
    }
    expect(held(job([], { checks: undefined }))).toEqual(none);
    expect(held(job([{ name: 'lint', ran: true, ok: true, errorCount: 0 }]))).toEqual(none);
    expect(held(job([uncounted], { status: 'running' }))).toEqual(none);
    expect(held(job([uncounted], { unverifiable: true }))).toEqual(none);
  });

  test('通過0件は件数なしと扱わない', () => {
    const measured = job([{ ...uncounted, passedCount: 0 }]);
    expect(judge('success', measured).ok).toBe(true);
    expect(judge('failure', measured).infrastructureHold).toBeUndefined();
  });

  test('他の検査が失敗していれば保留しない', () => {
    const lint: Check = { name: 'lint', ran: true, ok: false, errorCount: 2 };
    expect(held(job([unreadable(), lint]))).toEqual(none);
    expect(held(job([uncounted, { ...lint, ok: true }]))).toEqual(none);
    expect(held(job([uncounted, { ...lint, errorCount: 0 }]))).toEqual(none);
    const runtime: Check = {
      name: 'runtime',
      ran: false,
      ok: false,
      errorCount: 0,
      unverifiable: true,
    };
    const both = { checks: ['test', 'runtime'] };
    expect(held(job([unreadable(), runtime]))).toEqual([both, both]);
  });

  test('未達や不正な条件行があれば保留しない', () => {
    const measured = job([unreadable()], { acceptanceCriteria: ['条件1'] });
    expect(held(measured, [{ index: 1, status: 'unmet', evidence: 'x' }])).toEqual(none);
    expect(held(measured, 'broken')).toEqual(none);
    expect(held(measured, [])).toEqual(none);
    const readable = [{ index: 1, status: 'unverifiable', evidence: '件数を読めない' }];
    expect(judge('failure', measured, readable).infrastructureHold).toEqual({ checks: ['test'] });
  });

  test('古いジョブの申告は保留しない', () => {
    for (const over of [{ runId: 'run-old' }, { revision: 'old0000' }, { runId: undefined }]) {
      expect(held(job([unreadable()], over))).toEqual(none);
    }
  });

  test('errorCount のある未計測は差し戻す', () => {
    // node:test の出力を読めない場合は失敗扱いになる（件数なし、unverifiable なし）。
    const failed: Check = { name: 'test', ran: true, ok: false, errorCount: 1 };
    expect(held(job([failed]))).toEqual(none);
    expect(held(job([{ ...failed, ok: true, unverifiable: true }]))).toEqual(none);
  });
});

describe('指示文とゲートの条件', () => {
  const proof = (name: string): Check => ({ name, ran: true, ok: true, errorCount: 0 });
  const notRun: Check = { name: 'test', ran: false, ok: true, errorCount: 0 };
  const DOCS = ['docs-only', 'docs-no-named-tests', 'docs-style', 'docs-drift'];
  const NO_CHANGE = ['no-change', 'no-change-no-named-tests'];
  const prompt = (language: 'ja' | 'en') =>
    buildRoleTexts(1890, { title: 'Probe', description: null }, language).verifier.instruction;

  test('指示文の例外はゲートの受理条件と一致する', () => {
    for (const names of [DOCS, NO_CHANGE]) {
      expect(judge('success', job([notRun, ...names.map(proof)])).ok).toBe(true);
      for (const language of ['ja', 'en'] as const) {
        for (const name of names) expect(prompt(language)).toContain(`\`${name}\``);
      }
    }
  });

  test.each([
    ['ja', ['自己検証を1回やり直し', '検証の基盤の問題として保留', '製品の欠陥は `unmet`']],
    [
      'en',
      [
        're-run self-verification once',
        'held as a verification infrastructure problem',
        'a product defect is `unmet`',
      ],
    ],
  ] as const)('検証役の指示文に件数なしの扱いが入る (%s)', (language, parts) => {
    for (const part of parts) expect(prompt(language)).toContain(part);
  });
});
