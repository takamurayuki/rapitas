/**
 * phase-output-validator.claim-required.test
 *
 * The `json:verify-claim` block is required (task 1799): a report without a
 * readable one is sent back with a fixed-shape reason, and a report whose claim
 * matches the measured job is not judged on its wording.
 */
import { describe, expect, mock, test } from 'bun:test';
import { HONEST_PROSE, claimBlock, job, report } from '../../tests/helpers/verify-claim-fixtures';
import type { MeasuredVerification } from './verify-claim';

mock.module('../../config/database', () => ({
  prisma: {},
  ensureDatabaseConnection: () => Promise.resolve(),
}));
let loaded: MeasuredVerification | undefined;
mock.module('./verify-claim-loader', () => ({ loadMeasuredVerification: async () => loaded }));

const { validateVerify } = await import('./phase-output-validator');
const { validateOutputWithMeasured } = await import('./workflow-cli-executor-helpers');

const unclaimed = report('', '| unit | 3 passed | |');

describe('申告の無い verify.md', () => {
  test('空の本文は claim-missing', () => {
    for (const content of ['', '  \n']) {
      const r = validateVerify(content);
      expect(r.ok).toBe(false);
      expect(r.summary.startsWith('verify-claim claim-missing:')).toBe(true);
    }
  });

  test('申告の無い verify.md は申告なしで差し戻す', () => {
    const r = validateVerify(unclaimed, undefined, job());
    expect(r.ok).toBe(false);
    expect(r.summary.startsWith('verify-claim claim-missing:')).toBe(true);
    expect(r.summary).toContain('«申告なし»');
    expect(r.summary).toContain('`# 検証レポート` の見出しの後');
    expect(r.summary).toContain('{"version":1,"overall":"success"');
    // The reason is appended to verify.md: it must never open a fence of its own.
    expect(r.summary).not.toContain('\n');
    expect(r.summary.startsWith('```')).toBe(false);
  });

  test('申告なしの重大度は80', () => {
    expect(validateVerify(unclaimed).severity).toBe(80);
  });

  test('CLI の本文検証でも申告なしを差し戻す', async () => {
    loaded = undefined;
    const r = await validateOutputWithMeasured(1799, 'verify', unclaimed);
    expect(r.ok).toBe(false);
    expect(r.severity).toBe(80);
    expect(r.summary.startsWith('verify-claim claim-missing:')).toBe(true);
  });
});

describe('読めない申告', () => {
  test.each([
    ['閉じていない囲み', '```json:verify-claim\n{"version":1}'],
    ['不正な JSON', '```json:verify-claim\n{"version":1,\n```'],
    ['二重の囲み', `${claimBlock()}\n\n${claimBlock()}`],
    ['overall が日本語', claimBlock({ overall: '成功' })],
  ])('読めない申告は claim-malformed（表）: %s', (_name, block) => {
    const r = validateVerify(report(block), undefined, job());
    expect(r.ok).toBe(false);
    expect(r.severity).toBe(80);
    expect(r.summary.startsWith('verify-claim claim-malformed:')).toBe(true);
    expect(r.summary).toContain('申告が読めません。');
    expect(r.summary).toContain('{"version":1,"overall":"success"');
  });
});

describe('申告がある verify.md', () => {
  const prose = `${HONEST_PROSE}\n\n前回 ❌ と ⚠️ だった3項目は今回すべて完了\n前回失敗\n❌ 検証失敗`;

  test('実測と一致する申告は本文の語で差し戻さない', () => {
    expect(validateVerify(report(claimBlock(), prose), undefined, job()).ok).toBe(true);
  });

  test('差し戻し理由の追記は申告にならない', () => {
    const reason = validateVerify(unclaimed).summary;
    const appended = `\n\n## 差し戻し\n${reason}\n`;
    expect(validateVerify(unclaimed + appended).summary).toBe(reason);
    expect(validateVerify(report(claimBlock()) + appended, undefined, job()).ok).toBe(true);
  });

  test('CRLF でも判定は同じ', () => {
    const crlf = (s: string) => s.replace(/\n/g, '\r\n');
    expect(validateVerify(crlf(report(claimBlock())), undefined, job()).ok).toBe(true);
    expect(validateVerify(crlf(unclaimed)).summary).toBe(validateVerify(unclaimed).summary);
  });

  test('必須の節が欠けていれば申告が一致しても差し戻す', () => {
    const r = validateVerify(`# 検証レポート\n\n${claimBlock()}\n`, undefined, job());
    expect(r.ok).toBe(false);
    expect(r.missingSections).toContain('テスト結果');
  });
});
