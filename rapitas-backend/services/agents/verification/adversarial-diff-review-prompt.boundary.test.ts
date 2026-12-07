/**
 * adversarial-diff-review-prompt.boundary.test
 *
 * The diff-review prompt carries the plan's `## 境界条件` rows and the duty to
 * check a test per row — even when the table sits past the 6000-char plan
 * slice — and stays byte-identical when the plan has no usable table.
 */
import { describe, expect, test } from 'bun:test';
import { buildDiffReviewPrompt } from './adversarial-diff-review-prompt';

const INPUT = {
  taskTitle: 'T',
  taskDescription: 'D',
  goals: [],
  constraints: [],
  planContent: 'P',
  acceptanceCriteria: ['a1'],
  diffText: '+x',
  measuredVerification: 'M',
  verifyClaim: 'C',
};

const TABLE = `## 境界条件
| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |
| --- | --- | --- |
| 空の入力 | 例外にしない | handles empty input |
`;

describe('diff review prompt boundary rows', () => {
  test('includes the rows and asks for a test per row', () => {
    const prompt = buildDiffReviewPrompt({ ...INPUT, planContent: `# 計画\n\n${TABLE}` });
    expect(prompt).toContain('空の入力');
    expect(prompt).toContain('handles empty input');
    expect(prompt).toContain('行ごとにテスト');
  });

  test('diff review prompt includes table beyond slice limit', () => {
    const plan = `# 計画\n${'あ'.repeat(7000)}\n\n${TABLE}`;
    expect(plan.indexOf('空の入力')).toBeGreaterThan(6000);
    const prompt = buildDiffReviewPrompt({ ...INPUT, planContent: plan });
    expect(prompt).toContain('handles empty input');
    expect(prompt).toContain('行ごとにテスト');
  });

  test('diff review prompt unchanged without table', () => {
    for (const plan of [
      'P',
      '',
      '## 境界条件\n対象なし（純関数）',
      '## 境界条件\n本文だけ',
      '## 境界条件\n| 入力や状況 | 期待する振る舞い | 確かめるテストの名前 |\n| - | - | - |\n| a | 該当なし（無し） | なし |',
    ]) {
      expect(buildDiffReviewPrompt({ ...INPUT, planContent: plan })).not.toContain(
        '行ごとにテスト',
      );
    }
    // The byte-identical baseline for a plain plan is pinned by review-criteria.test.ts.
  });
});
