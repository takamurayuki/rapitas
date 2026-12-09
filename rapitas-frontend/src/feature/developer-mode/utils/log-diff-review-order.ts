/**
 * log-diff-review-order
 *
 * Keeps the verifier's 「実行完了」 behind the diff review. The completion line
 * of the run a review follows is held until every review that started has its
 * end line, then placed right after the last of them. Not responsible for
 * wording the lines (verify-stage-patterns does that).
 */

const RESULT_LINE = /^\[Result:/;
const REVIEW_START = /^\[VerifyStage\] start stage=diff_review run=(\S+)/;
const REVIEW_END = /^\[VerifyStage\] end stage=diff_review run=(\S+)/;

/**
 * Places the verifier's completion line after the diff review result.
 *
 * @param lines - Log lines in order / 順序どおりのログ行
 * @returns Lines with the completion after the review; unchanged without a review
 *   / 差分レビューの結果の後ろに完了行を置いた行（レビューが無ければそのまま）
 */
export function orderDiffReviewResult(lines: string[]): string[] {
  const started = new Set<string>();
  const ended = new Set<string>();
  let firstStart = -1;
  let lastEnd = -1;
  lines.forEach((line, i) => {
    const text = line.trim();
    const start = REVIEW_START.exec(text);
    if (start) {
      started.add(start[1]);
      if (firstStart < 0) firstStart = i;
    }
    const end = REVIEW_END.exec(text);
    if (end) {
      ended.add(end[1]);
      lastEnd = i;
    }
  });
  if (firstStart < 0) return lines;

  // The review follows the verifier, so the nearest completion above it is the verifier's.
  let held = -1;
  for (let i = firstStart - 1; i >= 0; i--) {
    if (RESULT_LINE.test(lines[i].trim())) {
      held = i;
      break;
    }
  }
  if (held < 0) return lines;

  const settled = [...started].every((runId) => ended.has(runId));
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (i !== held) out.push(line);
    // NOTE: While a review is running the completion stays hidden; the review line is the last one.
    if (settled && i === lastEnd) out.push(lines[held]);
  });
  return out;
}
