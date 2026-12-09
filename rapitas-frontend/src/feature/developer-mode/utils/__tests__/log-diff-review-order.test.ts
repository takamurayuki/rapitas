/**
 * log-diff-review-order tests
 *
 * The verify tab showed 「実行完了」 above the diff review (user report,
 * 2026-12-09). The verifier's completion line is held until every diff review
 * that started has ended, then placed right after the last result.
 */
import { orderDiffReviewResult } from '../log-diff-review-order';
import { transformLogsToSimple } from '../log-transformers';

const START = '[Codex] Starting execution...';
const DONE = '[Result: completed (12.0s)]';
const REVIEW_START = '[VerifyStage] start stage=diff_review run=r1';
const REVIEW_END = '[VerifyStage] end stage=diff_review run=r1 result=passed ms=2000 gate=-';
const GATE_START = '[VerifyStage] start stage=verification_gate run=g1';

describe('orderDiffReviewResult', () => {
  test('leaves a log without a diff review untouched', () => {
    const lines = [START, 'work', DONE, GATE_START];
    expect(orderDiffReviewResult(lines)).toEqual(lines);
  });

  test('hides the completion line while the review is running', () => {
    expect(orderDiffReviewResult([START, 'work', DONE, REVIEW_START])).toEqual([
      START,
      'work',
      REVIEW_START,
    ]);
  });

  test('places the completion line right after the review result', () => {
    expect(
      orderDiffReviewResult([START, DONE, REVIEW_START, 'juror', REVIEW_END, GATE_START]),
    ).toEqual([START, REVIEW_START, 'juror', REVIEW_END, DONE, GATE_START]);
  });

  test('moves only the completion of the run the review follows', () => {
    const earlier = '[Result: completed (3.0s)]';
    expect(orderDiffReviewResult([START, earlier, START, DONE, REVIEW_START, REVIEW_END])).toEqual([
      START,
      earlier,
      START,
      REVIEW_START,
      REVIEW_END,
      DONE,
    ]);
  });

  test('waits for every review that started', () => {
    const second = '[VerifyStage] start stage=diff_review run=r2';
    expect(orderDiffReviewResult([START, DONE, REVIEW_START, REVIEW_END, second])).toEqual([
      START,
      REVIEW_START,
      REVIEW_END,
      second,
    ]);
  });

  test('a review with nothing completed before it changes nothing', () => {
    const lines = [START, REVIEW_START, REVIEW_END];
    expect(orderDiffReviewResult(lines)).toEqual(lines);
  });
});

describe('the shown log', () => {
  test('実行完了 comes after the diff review result', () => {
    const shown = transformLogsToSimple([START, DONE, REVIEW_START, REVIEW_END]).map(
      (entry) => entry.message,
    );
    const done = shown.findIndex((m) => m.startsWith('実行完了'));
    const result = shown.findIndex((m) => m.startsWith('差分レビュー: 合格'));
    expect(result).toBeGreaterThanOrEqual(0);
    expect(done).toBeGreaterThan(result);
    expect(shown.filter((m) => m.startsWith('実行完了'))).toHaveLength(1);
  });
});
