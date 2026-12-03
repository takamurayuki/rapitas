/**
 * MarkdownComponents.test
 *
 * Inline code (`x` in a sentence) must render inline, and fenced code as a
 * block. react-markdown v9+ no longer passes the `inline` prop, so every code
 * span used to render as a full-width block in task descriptions.
 */
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import ReactMarkdown from 'react-markdown';
import { createMarkdownComponents } from './MarkdownComponents';

function renderMarkdown(source: string) {
  return render(<ReactMarkdown components={createMarkdownComponents()}>{source}</ReactMarkdown>);
}

describe('MarkdownComponents code', () => {
  it('renders a backtick span inside a sentence inline, not as a block', () => {
    const { container } = renderMarkdown('チェックは `stale === false` のときに付く。');
    const code = container.querySelector('code');
    expect(code?.textContent).toBe('stale === false');
    expect(code?.className).toContain('inline');
    expect(code?.className).not.toContain('block');
    // The sentence stays one paragraph around the code.
    expect(container.querySelector('p')?.textContent).toBe(
      'チェックは stale === false のときに付く。',
    );
  });

  it('renders inline code inside a list item inline', () => {
    const { container } = renderMarkdown('- 中身は `verification-view.ts:72` で比べる');
    expect(container.querySelector('li code')?.className).toContain('inline');
  });

  it('keeps a fenced block without a language as a block, even when it is one line', () => {
    const { container } = renderMarkdown('```\nbun test --isolate\n```');
    const code = container.querySelector('code');
    expect(code?.textContent?.trim()).toBe('bun test --isolate');
    expect(code?.className).toContain('block');
  });
});
