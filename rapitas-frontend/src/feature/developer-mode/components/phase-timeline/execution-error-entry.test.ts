/**
 * execution-error-entry tests
 *
 * 2026-12-09 (asked): the execution error is one row of the log, not a box
 * above it; a diff-review failure's findings are the row's detail.
 */
import { describe, expect, it } from 'vitest';
import { executionErrorEntry } from './execution-error-entry';
import ja from '../../../../../messages/fragments/ja/54-phaseTimeline.json';

const t = (key: string, values?: Record<string, string | number>) => {
  const text = key
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], ja.phaseTimeline);
  return String(text ?? key).replace(/\{(\w+)\}/g, (_, v: string) => String(values?.[v]));
};

const REVIEW = [
  '差分レビュー不合格: 受入基準2: [major] 節全体を文章で済ませる経路がある。（根拠: guidance.ts。） / 受入基準5: [minor] 空白を許さない。（根拠: table.ts。）',
  '',
  '【同種の反例と修正方針】',
  '- 受入基準2 [contract_mismatch] 節全体を文章で済ませる経路がある。',
  '  - ## 境界条件\\n対象なし（純関数）',
  'この種類全体を直し、反例の表をテストにすること。',
].join('\n');

describe('executionErrorEntry', () => {
  it('a diff-review failure is a short headline with the findings as detail', () => {
    const entry = executionErrorEntry(REVIEW, t);
    expect(entry.category).toBe('error');
    expect(entry.message).toBe('差分レビュー不合格（指摘 2件）');
    const detail = entry.detail ?? '';
    expect(detail).toContain('受入基準2 [major] 節全体を文章で済ませる経路がある。');
    expect(detail).toContain('  根拠: guidance.ts。');
    expect(detail).toContain('受入基準5 [minor] 空白を許さない。');
    expect(detail).toContain('同種の反例と修正方針');
    expect(detail).toContain('- 受入基準2 [contract_mismatch]');
    expect(detail).toContain('この種類全体を直し、反例の表をテストにすること。');
  });

  it('keeps the note of the title in the headline', () => {
    const entry = executionErrorEntry(
      '差分レビュー不合格（人間が指摘を受け入れ）: 受入基準1: [major] 足りない。',
      t,
    );
    expect(entry.message).toBe('差分レビュー不合格（指摘 1件・人間が指摘を受け入れ）');
  });

  it('a short plain error is one row without detail', () => {
    const entry = executionErrorEntry('Phase failed: boom', t);
    expect(entry).toEqual({
      category: 'error',
      iconName: 'XCircle',
      message: 'Phase failed: boom',
    });
  });

  it('a long or multi-line plain error keeps its full text as detail', () => {
    const long = 'Phase failed: ' + 'x'.repeat(300);
    expect(executionErrorEntry(long, t).detail).toBe(long);
    const multi = 'first line\nsecond line';
    const entry = executionErrorEntry(multi, t);
    expect(entry.message).toBe('first line');
    expect(entry.detail).toBe(multi);
  });
});
