/**
 * adversarial-diff-review-prompt.entry-point.test
 *
 * The diff-review prompt carries the plan's `## 本番の入口` rows and makes a row
 * without an entry-point test (or one that still passes without the component) a
 * blocking finding; it stays byte-identical when the plan has no usable table.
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

const TABLE = `## 本番の入口
| 部品 | 本番の入口 | 確かめるテストの名前 |
| --- | --- | --- |
| foo() | routes/x.ts POST /x | foo reached via POST /x |
`;

const BASELINE = buildDiffReviewPrompt({ ...INPUT, planContent: 'PLANX' })
  .split('PLANX')
  .join('@@PLAN@@');

describe('diff review prompt entry-point rows', () => {
  test('includes the rows and the blocking duty', () => {
    const prompt = buildDiffReviewPrompt({ ...INPUT, planContent: `# 計画\n\n${TABLE}` });
    expect(prompt).toContain('foo() ← routes/x.ts POST /x');
    expect(prompt).toContain('部品を外すと落ちる');
    expect(prompt).toContain('impact: blocking');
  });

  test('table beyond the 6000-char plan slice still reaches the jury', () => {
    const plan = `# 計画\n${'あ'.repeat(7000)}\n\n${TABLE}`;
    expect(plan.indexOf('foo()')).toBeGreaterThan(6000);
    expect(buildDiffReviewPrompt({ ...INPUT, planContent: plan })).toContain('impact: blocking');
  });

  test('absent plan leaves diff review prompt unchanged', () => {
    for (const plan of [
      '計画本文のみ',
      '## 本番の入口\n本文だけ',
      '## 本番の入口\n| 部品 | 本番の入口 | 確かめるテストの名前 |\n| - | - | - |\n| a | 該当なし（無し） | なし |',
      '```\n' + TABLE + '```',
    ]) {
      const prompt = buildDiffReviewPrompt({ ...INPUT, planContent: plan });
      expect(prompt).not.toContain('### 本番の入口');
      // Byte-identity: with the plan text masked, an unusable plan yields the table-less baseline.
      expect(prompt.split(plan).join('@@PLAN@@')).toBe(BASELINE);
    }
  });
});
