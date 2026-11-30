import { describe, expect, it } from 'vitest';
import { stripRepairFeedback } from './strip-repair-feedback';

const block = [
  '<!-- repair-feedback:start -->',
  '# 検証フェーズからの差し戻し（自己修復 1 回目）',
  '- 失敗を実際に解消する。',
  '<!-- repair-feedback:end -->',
].join('\n');

describe('stripRepairFeedback', () => {
  it('removes the appended block and keeps the report', () => {
    const out = stripRepairFeedback(`# 検証レポート\n\n本文\n\n---\n\n${block}\n`);
    expect(out).toContain('本文');
    expect(out).not.toContain('repair-feedback');
    expect(out).not.toContain('検証フェーズからの差し戻し');
  });

  it('removes every block when there are several', () => {
    const out = stripRepairFeedback(`A\n${block}\nB\n${block}`);
    expect(out).toContain('A');
    expect(out).toContain('B');
    expect(out).not.toContain('repair-feedback');
  });

  it('leaves a start marker with no end alone, so the report is never cut off', () => {
    const text = '# 検証レポート\n<!-- repair-feedback:start -->\n残りの本文';
    expect(stripRepairFeedback(text)).toBe(text);
  });

  it('returns content without a block unchanged', () => {
    expect(stripRepairFeedback('# 計画\n- 項目')).toBe('# 計画\n- 項目');
  });
});
