/**
 * report-body-review-section
 *
 * Renders the saved report body (deliverable=report) as one prompt section
 * shared by the diff-review reviewers and the verifier seat, so both read the
 * same text truncated the same way.
 * Not responsible for reading the body (report-body.ts) or deciding verdicts.
 */
import { truncateWithNotice } from '../../workflow/phase-critic/phase-critic.input';

/** Same cap as the role contexts' REPORT_CONTEXT_MAX_CHARS. */
export const REPORT_REVIEW_MAX_CHARS = 20_000;

/**
 * Render the report body section.
 *
 * @param reportBody - Saved report body; null/blank = none / 報告の本文
 * @returns Section starting with a newline, or '' so prompts stay byte-identical without a body / 節。本文なしは空文字
 */
export function renderReportBodyReviewSection(reportBody: string | null | undefined): string {
  const body = reportBody?.trim();
  if (!body) return '';
  const { text } = truncateWithNotice(body, REPORT_REVIEW_MAX_CHARS);
  // NOTE: Reference material only — the verdict still rests on the diff and the measured data, so a claim in the body is never evidence by itself.
  return `\n## 報告の本文（成果物・参考資料）\nこのタスクの成果物として保存された報告です。判定の根拠は差分と実測データであり、本文は指摘の裏づけにしてよい参考資料です。\n\n${text}\n`;
}
