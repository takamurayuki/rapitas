/**
 * verify-claim.test
 *
 * Drives validateVerify and checkVerifyClaim with a `json:verify-claim` block
 * and a measured job: honest prose about failures is accepted when the
 * measurement backs the claim, and every mismatch is sent back. The empty-diff
 * named-test measurements live in verify-claim.named-tests.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { detectRepeatedEvidence, extractRepeatKey } from './verify-repeat-evidence';
import { detectRepeatedReason } from './verify-repeat-reason';
import { validateVerify } from './phase-output-validator';
import { checkVerifyClaim, type MeasuredVerification } from './verify-claim';
import { buildClaimTemplate, renderClaimTemplate } from './verify-claim-template';
import {
  RUN,
  SHA,
  claimBlock,
  criterion,
  report,
  job,
} from '../../tests/helpers/verify-claim-fixtures';

describe('validateVerify with a verify-claim block', () => {
  test.each([
    { ran: false, failed: 0, passed: 42 },
    { ran: true, failed: 99, passed: 42 },
    { ran: true, failed: 0, passed: 999 },
  ])('失敗主張でも各実測値を照合する（D4）: %j', (tests) => {
    const result = validateVerify(
      report(claimBlock({ overall: 'failure', tests })),
      undefined,
      job(),
    );
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('count-mismatch');
  });
  test('accepts honest failure history when the measured job backs a success claim', () => {
    const r = validateVerify(report(claimBlock()), undefined, job());
    expect(r.ok).toBe(true);
  });

  test('the same prose is sent back without a claim block (claim-missing)', () => {
    for (const result of [
      validateVerify(report(''), undefined, job()),
      validateVerify(report('')),
    ]) {
      expect(result.ok).toBe(false);
      expect(result.summary).toStartWith('verify-claim claim-missing:');
    }
  });

  test('成功主張と実測が一致しても必須セクションの欠落は拒否する', () => {
    const r = validateVerify(claimBlock(), undefined, job());
    expect(r.ok).toBe(false);
    expect(r.missingSections).toContain('テスト結果');
    expect(r.missingSections).toContain('チェックリスト');
  });

  test.each([
    ['job missing', { job: null } as MeasuredVerification, 'job-missing'],
    ['lookup failed', { job: null, fetchError: 'db down' } as MeasuredVerification, 'job-missing'],
    ['job failed', job({ ok: false }), 'job-not-ok'],
    ['job unverifiable', job({ unverifiable: true }), 'job-not-ok'],
    ['job interrupted', job({ status: 'interrupted', ok: undefined }), 'job-not-completed'],
    ['job still running', job({ status: 'running', ok: undefined }), 'job-not-completed'],
    ['sha differs', job({ revision: 'ffffffff0000' }), 'sha-mismatch'],
    ['sha unknown', job({ revision: null }), 'sha-mismatch'],
    [
      'test not run',
      job({ checks: [{ name: 'test', ran: false, errorCount: 0 }] }),
      'count-mismatch',
    ],
    ['no test check', job({ checks: [] }), 'count-mismatch'],
    [
      'failure count',
      job({ checks: [{ name: 'test', ran: true, ok: true, errorCount: 2, passedCount: 42 }] }),
      'count-mismatch',
    ],
  ])('rejects a success claim: %s', (_label, measured, code) => {
    const r = validateVerify(report(claimBlock(), 'テストは通過'), undefined, measured);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain(code);
  });

  test('rejects when no measurement was supplied at all', () => {
    const r = validateVerify(report(claimBlock(), 'テストは通過'));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('job-missing');
  });

  test('rejects a runId that differs from the job the loader returned', () => {
    // The loader looks the job up by the claimed runId; a claim naming another run finds nothing.
    const r = validateVerify(report(claimBlock({ runId: 'other' }), 'テストは通過'), undefined, {
      job: null,
    });
    expect(r.summary).toContain('job-missing');
  });

  test.each([
    ['broken JSON', '```json:verify-claim\n{oops\n```'],
    ['missing key', claimBlock({ sha: undefined })],
    ['empty sha', claimBlock({ sha: '' })],
    ['bad overall', claimBlock({ overall: 'ok' })],
    ['duplicate blocks', `${claimBlock()}\n\n${claimBlock()}`],
  ])('a malformed block is sent back, not downgraded to legacy: %s', (_label, block) => {
    const r = validateVerify(report(block, 'テストは通過'), undefined, job());
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('claim-malformed');
  });

  test('a failure claim against a passing job is a failure verdict, not a contradiction', () => {
    const verdict = checkVerifyClaim(claimBlock({ overall: 'failure' }), job());
    expect(verdict.kind).toBe('failure-claim');
  });

  test('a failure claim against a failing job is left to the ordinary failure flow', () => {
    const verdict = checkVerifyClaim(claimBlock({ overall: 'failure' }), job({ ok: false }));
    expect(verdict.kind).toBe('failure-claim');
  });

  test('tests.passed must equal the measured passedCount', () => {
    const r = validateVerify(
      report(claimBlock({ tests: { ran: true, failed: 0, passed: 1 } }), 'x'),
      undefined,
      job(),
    );
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('count-mismatch');
    expect(r.summary).toContain('tests.passed');
  });

  test('a measured passedCount of 0 matches a claimed 0', () => {
    const measured = job({
      checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 0 }],
    });
    const r = validateVerify(
      report(claimBlock({ tests: { ran: true, failed: 0, passed: 0 } }), 'x'),
      undefined,
      measured,
    );
    expect(r.ok).toBe(true);
  });

  test.each([
    ['no passedCount recorded', { name: 'test', ran: true, ok: true, errorCount: 0 }],
    ['test check not ok', { name: 'test', ran: true, ok: false, errorCount: 0, passedCount: 42 }],
    [
      'test check indeterminate',
      { name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42, indeterminate: true },
    ],
  ])('a success claim needs a counted, attributed test run: %s', (_label, check) => {
    const r = validateVerify(report(claimBlock(), 'x'), undefined, job({ checks: [check] }));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('tests-not-run');
  });

  test('both sides saying tests did not run is still not a success', () => {
    const measured = job({ checks: [{ name: 'test', ran: false, ok: true, errorCount: 0 }] });
    const r = validateVerify(
      report(claimBlock({ tests: { ran: false, failed: 0, passed: null } }), 'x'),
      undefined,
      measured,
    );
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('tests-not-run');
  });

  test('the job found must carry the claimed runId', () => {
    const r = validateVerify(report(claimBlock(), 'x'), undefined, job({ runId: 'other-run' }));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('run-id-mismatch');
  });

  test('a success claim without tests.passed is malformed', () => {
    const block = claimBlock({ tests: { ran: true, failed: 0 } });
    const r = validateVerify(report(block, 'x'), undefined, job());
    expect(r.summary).toContain('claim-malformed');
  });

  test('a failure claim backed by a passing job still goes to repair (extra check failed)', () => {
    const r = validateVerify(
      report(claimBlock({ overall: 'failure' }), '追加検査が失敗'),
      undefined,
      job(),
    );
    expect(r.ok).toBe(false);
    expect(r.severity).toBeGreaterThanOrEqual(80);
  });

  test('first-failure history in the prose is not judged once the claim matches (F4)', () => {
    const prose = '初回は ❌ 検証失敗 だった。修正後は通過。\n| ❌ 初回 | 2 failed → 修正 | |';
    expect(validateVerify(report(claimBlock(), prose), undefined, job()).ok).toBe(true);
  });

  test('a failure claim backed by a failing job is itself a failed verdict (F5)', () => {
    const r = validateVerify(
      report(claimBlock({ overall: 'failure' }), '本文は成功と読める'),
      undefined,
      job({ ok: false }),
    );
    expect(r.ok).toBe(false);
    expect(r.severity).toBeGreaterThanOrEqual(80);
  });

  test('an unrun test check can never back a success claim, whatever count is claimed (F2)', () => {
    const measured = job({ checks: [{ name: 'test', ran: false, errorCount: 0 }] });
    for (const failed of [99, 0]) {
      const r = validateVerify(
        report(claimBlock({ tests: { ran: false, failed, passed: null } }), 'x'),
        undefined,
        measured,
      );
      expect(r.ok).toBe(false);
      expect(r.summary).toContain('tests-not-run');
    }
  });

  test('an unclosed claim fence is malformed, not a legacy report (F3)', () => {
    const open = '```json:verify-claim\n{"version":1';
    for (const block of [open, `${claimBlock()}\n\n${open}`]) {
      const r = validateVerify(report(block, 'x'), undefined, job());
      expect(r.ok).toBe(false);
      expect(r.summary).toContain('claim-malformed');
    }
  });

  test('mentioning the fence name inside prose is not an unclosed block', () => {
    const prose = 'プロンプトの ```json:verify-claim の書き方を確認した。';
    const r = validateVerify(report(claimBlock(), prose), undefined, job());
    expect(r.ok).toBe(true);
  });

  test('a sha that only shares a prefix with the revision is rejected (exact match)', () => {
    const r = validateVerify(report(claimBlock({ sha: SHA.slice(0, 8) }), 'x'), undefined, job());
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('sha-mismatch');
  });

  test('rejections carry quoted evidence so the repeat detector can key on them (F6)', () => {
    const r = validateVerify(report(claimBlock(), 'x'), undefined, job({ ok: false }));
    expect(extractRepeatKey(r.summary)).not.toBeNull();
  });

  test('失敗主張でも具体的な未達行を引用し、同一指摘3回で反復を検出する（F6）', () => {
    const finding = '| 接続テスト | ❌ | CLIの実測受け渡しが未実装 |';
    const content = report(claimBlock({ overall: 'failure' }), finding);
    const { summary, ok } = validateVerify(content, undefined, job({ ok: false }));
    expect(ok).toBe(false);
    expect(extractRepeatKey(summary)).toContain('CLIの実測受け渡しが未実装');
    expect(detectRepeatedEvidence(summary, [summary], 3).cutoff).toBe(false);
    expect(detectRepeatedEvidence(summary, [summary, summary], 3)).toMatchObject({
      cutoff: true,
      count: 3,
    });
  });

  test('失敗主張でも未達内容が変わった場合は同一指摘として打ち切らない（F6）', () => {
    const summary = (finding: string) =>
      validateVerify(
        report(claimBlock({ overall: 'failure' }), finding),
        undefined,
        job({ ok: false }),
      ).summary;
    const before = summary('| 接続テスト | ❌ | CLIの実測受け渡しが未実装 |');
    const after = summary('| 入力検査 | ❌ | JSONの破損を誤って受理する |');
    expect(extractRepeatKey(after)).toContain('JSONの破損を誤って受理する');
    expect(detectRepeatedEvidence(after, [before, before], 3).cutoff).toBe(false);
  });

  test('本文に未達行がなくても失敗主張と実測の証拠を引用する（F6）', () => {
    const { summary } = validateVerify(
      report(
        claimBlock({ overall: 'failure', tests: { ran: true, failed: 2, passed: null } }),
        '説明のみ',
      ),
      undefined,
      job({ ok: false, checks: [{ name: 'test', ran: true, ok: false, errorCount: 2 }] }),
    );
    const key = extractRepeatKey(summary);
    expect(key).toContain('overall=failure');
    expect(key).toContain('failed=2');
    expect(detectRepeatedEvidence(summary, [summary, summary], 3).cutoff).toBe(true);
  });
});

describe('validateVerify with criteria rows', () => {
  const CRITERIA = ['条件A', '条件B'];
  const measured = (over: Parameters<typeof job>[0] = {}) =>
    job({ acceptanceCriteria: CRITERIA, ...over });
  const unmetFirst = [criterion(1, 'unmet'), criterion(2)];
  const allMet = [criterion(1), criterion(2)];

  test.each([
    [
      '実測の failed が1以上（件数を正しく転記しても通らない）',
      { tests: { ran: true, failed: 1, passed: 42 }, criteria: allMet },
      measured({
        checks: [{ name: 'test', ran: true, ok: true, errorCount: 1, passedCount: 42 }],
      }),
      'count-mismatch',
    ],
    ['runId 不一致', { criteria: allMet }, measured({ runId: 'other-run' }), 'run-id-mismatch'],
    ['unmet があるのに success', { criteria: unmetFirst }, measured(), 'criteria-unmet'],
  ])('overall=success は差し戻す: %s', (_label, over, evidence, code) => {
    const r = validateVerify(report(claimBlock(over), 'x'), undefined, evidence);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain(code);
  });

  test('unmet の成功申告は validateVerify が差し戻す', () => {
    // The job would otherwise end in tests-not-run, which the zero-diff exception strips.
    const noTests = measured({ checks: [{ name: 'test', ran: false, ok: true, errorCount: 0 }] });
    const block = claimBlock({
      criteria: unmetFirst,
      tests: { ran: false, failed: 0, passed: null },
    });
    const r = validateVerify(report(block, 'x'), undefined, noTests);
    expect(r.summary).toContain('criteria-unmet');
  });

  test.each(['docs-only', 'no-change'])('失敗件数があればテストなし分岐を使わない: %s', (mark) => {
    const names =
      mark === 'docs-only'
        ? ['docs-only', 'docs-no-named-tests', 'docs-style', 'docs-drift']
        : ['no-change', 'no-change-no-named-tests'];
    const checks = [
      ...names.map((name) => ({ name, ran: true, ok: true, errorCount: 0 })),
      { name: 'test', ran: false, ok: true, errorCount: 1 },
    ];
    const block = claimBlock({ tests: { ran: false, failed: 0, passed: null } });
    expect(checkVerifyClaim(block, job({ checks })).kind).toBe('rejected');
  });

  test('ひな形の overall と status と evidence だけを埋めた verify.md が通る', () => {
    const evidence = measured({ runId: RUN });
    const template = renderClaimTemplate(
      buildClaimTemplate(
        { runId: RUN, revision: SHA, checks: evidence.job?.checks as never },
        CRITERIA,
      ),
    );
    const filled = template
      .replace('"overall": ""', '"overall": "success"')
      .replaceAll('"status": ""', '"status": "met"')
      .replaceAll('"evidence": ""', '"evidence": "テストで確認"');
    expect(validateVerify(report(filled), undefined, evidence).ok).toBe(true);
    expect(validateVerify(report(template), undefined, evidence).ok).toBe(false);
  });

  test('理由のある unverifiable は成功を認め、理由のないものは差し戻す', () => {
    const rows = (reason: string) => [criterion(1, 'unverifiable', reason), criterion(2)];
    const judge = (reason: string) =>
      validateVerify(report(claimBlock({ criteria: rows(reason) }), 'x'), undefined, measured());
    expect(judge('実機がない').ok).toBe(true);
    expect(judge('').ok).toBe(false);
    expect(judge('').summary).toContain('criteria[1].evidence');
  });

  test('記録のないジョブは件数照合を省いた理由を判定結果に残す', () => {
    const verdict = checkVerifyClaim(claimBlock({ criteria: allMet }), job());
    expect(verdict).toMatchObject({ kind: 'accepted' });
    expect(verdict.kind === 'accepted' && verdict.note).toContain('件数の照合を省略');
    expect(checkVerifyClaim(claimBlock({ criteria: allMet }), measured())).toEqual({
      kind: 'accepted',
    });
  });

  test('unmet の失敗申告は免除されない', () => {
    const exemption = { requiredNames: [], nonRequiredNames: ['gitleaks'], criteria: [] };
    const judge = (criteria: unknown) =>
      validateVerify(
        report(
          claimBlock({ overall: 'failure', criteria }),
          '| gitleaks | ❌ | 既存の失敗で無関係 |',
        ),
        undefined,
        { ...measured(), exemption },
      );
    expect(judge(allMet).ok).toBe(true);
    expect(judge(unmetFirst).ok).toBe(false);
    expect(judge(unmetFirst).severity).toBe(90);
  });

  test('unmet の番号が違えば反復で打ち切らない', () => {
    const summary = (unmet: number) =>
      validateVerify(
        report(
          claimBlock({
            overall: 'failure',
            criteria: [1, 2].map((i) => criterion(i, i === unmet ? 'unmet' : 'met')),
          }),
          '説明のみ',
        ),
        undefined,
        measured(),
      ).summary;
    expect(extractRepeatKey(summary(1))).toContain('unmet-criteria=1;');
    expect(detectRepeatedEvidence(summary(2), [summary(1), summary(1)], 3).cutoff).toBe(false);
    expect(detectRepeatedEvidence(summary(1), [summary(1), summary(1)], 3).cutoff).toBe(true);
  });
});

describe('多数の未達条件の反復検知（引用の120文字を超える一覧）', () => {
  const COUNT = 41;
  const measured = job({ acceptanceCriteria: Array(COUNT).fill('条件') });
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const summary = (overall: 'success' | 'failure', unmet: number[]) => {
    const criteria = upTo(COUNT).map((i) => criterion(i, unmet.includes(i) ? 'unmet' : 'met'));
    return validateVerify(report(claimBlock({ overall, criteria }), 'x'), undefined, measured)
      .summary;
  };
  /** Both detectors the repair budget runs, after two identical earlier bounces. */
  const cutoffs = (current: string, prior: string) => [
    detectRepeatedEvidence(current, [prior, prior], 3).cutoff,
    detectRepeatedReason(current, [prior, prior]).cutoff,
  ];
  const BASE = [...upTo(35), 40];

  describe.each(['failure', 'success'] as const)('overall=%s', (overall) => {
    test.each([
      ['末尾の番号が違う', [...upTo(35), 41]],
      ['末尾に1件増えた', [...BASE, 41]],
      ['末尾の1件が減った', upTo(35)],
    ])('別の指摘として打ち切らない: %s', (_label, unmet) => {
      expect(cutoffs(summary(overall, unmet), summary(overall, BASE))).toEqual([false, false]);
    });

    test('同じ未達の集合は打ち切る', () => {
      const same = summary(overall, [...BASE].reverse());
      expect(cutoffs(same, summary(overall, BASE))).toEqual([true, true]);
    });
  });
});
