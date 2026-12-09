/**
 * phase-output-validator.repair-reason.test
 *
 * Task 1890: the reason of a failure claim states what the job measured. A job
 * that passed is never described as failed.
 */
import { describe, expect, test } from 'bun:test';
import { validateVerify } from './phase-output-validator';
import { classifyRepairCause } from './repair-cause';

const report = (failed: number) =>
  [
    '## テスト結果',
    '| 追加の検査 | ❌ 失敗 |',
    '```json:verify-claim',
    JSON.stringify({
      version: 1,
      overall: 'failure',
      runId: 'r',
      sha: 's',
      tests: { ran: true, failed, passed: 8 },
      criteria: [],
    }),
    '```',
  ].join('\n');

const reasonFor = (ok: boolean) => {
  const failed = ok ? 0 : 1;
  return validateVerify(report(failed), undefined, {
    job: {
      runId: 'r',
      revision: 's',
      status: 'completed',
      ok,
      checks: [{ name: 'test', ran: true, ok, errorCount: failed, passedCount: 8 }],
    },
  }).summary;
};

describe('失敗の主張の差し戻し理由', () => {
  test('測定が ok なら failed too と書かない', () => {
    const reason = reasonFor(true);
    expect(reason).not.toContain('measured job failed too');
    expect(reason).toStartWith(
      'verify.md claims failure although the measured job passed; repair is required.',
    );
    expect(reason).toContain('追加の検査');
  });

  test('測定が失敗なら従来の文のまま', () => {
    expect(reasonFor(false)).toStartWith(
      'verify.md claims failure and the measured job failed too; repair is required.',
    );
  });

  test('どちらの理由も同じ原因に分類される', () => {
    const kinds = [true, false].map(
      (ok) => classifyRepairCause({ reason: reasonFor(ok), verifyContent: report(0) }).kind,
    );
    expect(kinds).toEqual(['capability', 'capability']);
  });
});
