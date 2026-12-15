/**
 * WorkflowFileContent — regenerating empty-state text
 *
 * 2026-12-07 (asked): while research.md / plan.md is regenerated after a critic
 * rejection, the banner under the viewer already says 「…品質チェックで却下されました。
 * 再生成中です。」. The empty state in the middle repeated it. It now says only
 * where the new content will appear.
 */
import { describe, expect, it } from 'vitest';
import ja from '../../../../messages/fragments/ja/16-workflow.json';
import en from '../../../../messages/fragments/en/16-workflow.json';

describe('regenerating empty-state text', () => {
  it('does not repeat the critic-rejection banner (ja)', () => {
    const text = ja.workflow.fileContent.regenerating;
    expect(text).not.toMatch(/品質チェック|再生成/);
    expect(text).toBe('新しい内容ができると、ここに表示されます');
  });

  it('does not repeat the critic-rejection banner (en)', () => {
    const text = en.workflow.fileContent.regenerating;
    expect(text).not.toMatch(/quality|regenerat/i);
  });
});
