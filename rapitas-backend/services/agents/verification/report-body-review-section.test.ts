/**
 * report-body-review-section.test
 *
 * The report-body section shared by the diff-review reviewers and the
 * verifier seat: absent body renders nothing, a long one is truncated once.
 */
import { describe, test, expect } from 'bun:test';
import {
  renderReportBodyReviewSection,
  REPORT_REVIEW_MAX_CHARS,
} from './report-body-review-section';

describe('renderReportBodyReviewSection', () => {
  test.each([null, undefined, '', '   \n\t'])('空白のみの本文は節を出さない(%p)', (v) => {
    expect(renderReportBodyReviewSection(v)).toBe('');
  });

  test('本文があれば参考資料の見出しと本文が現れる', () => {
    const s = renderReportBodyReviewSection('結論: 変更なし');
    expect(s).toContain('## 報告の本文（成果物・参考資料）');
    expect(s).toContain('結論: 変更なし');
    expect(s.startsWith('\n')).toBe(true);
  });

  test('日本語の本文がそのまま現れる', () => {
    expect(renderReportBodyReviewSection('日本語 `code` <b>')).toContain('日本語 `code` <b>');
  });

  test('上限ちょうどの本文は中略されない', () => {
    const body = 'a'.repeat(REPORT_REVIEW_MAX_CHARS);
    expect(renderReportBodyReviewSection(body)).toContain(body);
  });

  test('上限超の本文は中略される', () => {
    const body = 'a'.repeat(REPORT_REVIEW_MAX_CHARS + 1);
    const s = renderReportBodyReviewSection(body);
    expect(s).not.toContain(body);
    expect(s.length).toBeLessThan(REPORT_REVIEW_MAX_CHARS + 500);
  });
});
