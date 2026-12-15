/**
 * criteria-review.partial-rewrite.test
 *
 * A reviewer that returns only the criteria it changed must not shrink the set:
 * the rewrite read from research.md is what gets written as the task's criteria.
 * Reproduces tasks 1920 and 1921 (2026-12-15), which went from four criteria to one.
 */
import { describe, expect, it } from 'bun:test';
import { extractResearchCriteriaReview } from './criteria-review';

const ORIGINAL = ['条件A', '条件B', '条件C', '条件D'];

function research(block: Record<string, unknown>): string {
  return ['# 調査', '```json criteria-review', JSON.stringify(block), '```'].join('\n');
}

const finding = (index: number, kind = 'insufficient') => ({ index, kind, problem: '問題' });

describe('a rewrite that lists only what changed', () => {
  it('keeps the criteria it does not mention, in their place (task 1921)', () => {
    const review = extractResearchCriteriaReview(
      research({
        verdict: 'revise',
        findings: [finding(1)],
        proposed: ['条件B改'],
        replaces: [[1]],
      }),
      ORIGINAL,
    );
    expect(review?.proposed).toEqual(['条件A', '条件B改', '条件C', '条件D']);
    expect(review?.replaces).toEqual([[0], [1], [2], [3]]);
  });

  it('puts a criterion that merges two at the first of them and appends new ones', () => {
    const review = extractResearchCriteriaReview(
      research({
        verdict: 'revise',
        findings: [finding(2)],
        proposed: ['新しい条件', '条件CとDを合わせた'],
        replaces: [[], [2, 3]],
      }),
      ORIGINAL,
    );
    expect(review?.proposed).toEqual(['条件A', '条件B', '条件CとDを合わせた', '新しい条件']);
    expect(review?.replaces).toEqual([[0], [1], [2, 3], []]);
  });

  it('drops a criterion only when a finding calls it unrelated', () => {
    const review = extractResearchCriteriaReview(
      research({
        verdict: 'revise',
        findings: [finding(0), finding(3, 'unrelated')],
        proposed: ['条件A改'],
        replaces: [[0]],
      }),
      ORIGINAL,
    );
    expect(review?.proposed).toEqual(['条件A改', '条件B', '条件C']);
  });
});

describe('a rewrite that already covers the whole set', () => {
  it('is left exactly as the reviewer wrote it', () => {
    const block = {
      verdict: 'revise',
      findings: [finding(0)],
      proposed: ['新規', '条件A改', '条件B', '条件C', '条件D'],
      replaces: [[], [0], [1], [2], [3]],
    };
    const review = extractResearchCriteriaReview(research(block), ORIGINAL);
    expect(review?.proposed).toEqual(block.proposed);
    expect(review?.replaces).toEqual(block.replaces);
  });

  it('is not guessed at when the reviewer gave no pairing', () => {
    const review = extractResearchCriteriaReview(
      research({ verdict: 'revise', findings: [finding(0)], proposed: ['全体の書き直し'] }),
      ORIGINAL,
    );
    expect(review?.proposed).toEqual(['全体の書き直し']);
  });
});
