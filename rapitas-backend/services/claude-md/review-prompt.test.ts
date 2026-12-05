/**
 * review-prompt.test
 *
 * The parser's contract is that a bad reply degrades to "no questions" — the
 * mechanical findings are still worth showing, and blocking the wizard on a
 * parse failure would be a worse outcome than a thinner review. Moved from the
 * Next.js route's test.
 */
import { describe, expect, it } from 'bun:test';
import { parseReviewQuestions } from './review-prompt';

const wrap = (questions: unknown) => JSON.stringify({ questions });

describe('parseReviewQuestions', () => {
  it('reads well-formed questions', () => {
    const question = {
      id: 'scale',
      question: '同時接続はどの規模ですか',
      impact: 'Redis常設の要否が変わります',
      options: ['〜10人', '〜100人', '〜1万人'],
    };

    expect(parseReviewQuestions(wrap([question]))).toEqual([question]);
  });

  it('tolerates a fenced code block', () => {
    const out = parseReviewQuestions('```json\n' + wrap([{ id: 'a', question: 'q' }]) + '\n```');

    expect(out.map((q) => q.id)).toEqual(['a']);
  });

  it('recovers the object when the model wraps it in prose', () => {
    const out = parseReviewQuestions(
      `確認事項をまとめました。\n${wrap([{ id: 'a', question: 'q' }])}\n以上です。`,
    );

    expect(out.map((q) => q.id)).toEqual(['a']);
  });

  it('degrades to no questions instead of throwing', () => {
    for (const bad of ['', 'not json at all', '{', '{"questions": "nope"}', '[]']) {
      expect(parseReviewQuestions(bad)).toEqual([]);
    }
  });

  it('drops entries that cannot be answered or would collide', () => {
    const out = parseReviewQuestions(
      wrap([
        { id: 'a', question: '1件目' },
        { id: '', question: 'IDなし' },
        { id: 'b', question: '   ' },
        { id: 'a', question: 'ID重複' },
      ]),
    );

    expect(out.map((q) => q.id)).toEqual(['a']);
    expect(out[0]?.question).toBe('1件目');
  });

  it('caps the list so the step stays answerable', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `q${i}`, question: `質問${i}` }));

    expect(parseReviewQuestions(wrap(many))).toHaveLength(8);
  });

  it('keeps at most four options and discards non-strings', () => {
    const out = parseReviewQuestions(
      wrap([{ id: 'a', question: 'q', options: ['1', 2, '', '3', '4', '5', '6'] }]),
    );

    expect(out[0]?.options).toEqual(['1', '3', '4', '5']);
  });

  it('defaults a missing impact to empty rather than dropping the question', () => {
    const out = parseReviewQuestions(wrap([{ id: 'a', question: 'q' }]));

    expect(out[0]?.impact).toBe('');
    expect(out[0]?.options).toEqual([]);
  });
});
