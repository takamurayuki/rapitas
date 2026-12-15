/**
 * verifier-seat.report-body.test
 *
 * The saved report body reaches the verifier seat as the same section the
 * reviewers get; a task without one gets a byte-identical prompt.
 */
import { describe, test, expect } from 'bun:test';
import { buildVerifierPrompt } from './verifier-seat';
import { buildDiffReviewPrompt } from './adversarial-diff-review-prompt';
import { renderReportBodyReviewSection } from './report-body-review-section';

const base = { taskTitle: 'T', planContent: '# plan', acceptanceCriteria: ['c1'], diffText: '+x' };
const vbase = { ...base, disputed: [{ severity: 'major', summary: 's' }] as never };

describe('buildVerifierPrompt — 報告の本文', () => {
  test('長大な本文は中略され審査役と検証席で同じになる', () => {
    const body = 'x'.repeat(30_000);
    const section = renderReportBodyReviewSection(body);
    expect(buildDiffReviewPrompt({ ...base, reportBody: body })).toContain(section);
    expect(buildVerifierPrompt({ ...vbase, reportBody: body })).toContain(section);
  });

  test('本文があれば検証席の入力に現れる', () => {
    const p = buildVerifierPrompt({ ...vbase, reportBody: '報告の結論ABC' });
    expect(p).toContain('## 報告の本文（成果物・参考資料）');
    expect(p).toContain('報告の結論ABC');
    expect(p.indexOf('報告の結論ABC')).toBeLessThan(p.indexOf('## 最終差分'));
  });

  test.each([undefined, null, '', '  \n '])(
    'reportBody が %p のとき検証席の入力が従来と一致する',
    (v) => {
      expect(buildVerifierPrompt({ ...vbase, reportBody: v })).toBe(buildVerifierPrompt(vbase));
    },
  );
});
