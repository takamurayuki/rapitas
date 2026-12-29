/**
 * Tests for mermaid-block
 *
 * Mocks the mermaid module (real rendering is async browser DOM work) and
 * covers: mermaid fences routing to MermaidBlock through MarkdownView, other
 * fences staying code blocks, the raw-source error fallback, and the hast
 * fence-source extraction helper.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { MermaidBlock, extractMermaidSource } from './mermaid-block';
import { MarkdownView } from './MarkdownView';

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({
  default: { initialize: mocks.initialize, render: mocks.render },
}));

const MESSAGES = {
  common: {
    mermaidRenderError: '図の描画に失敗したため、ソースを表示しています',
    mermaidRendering: '図を描画中...',
  },
};

const renderWithIntl = (ui: ReactElement) =>
  render(
    <NextIntlClientProvider locale="ja" messages={MESSAGES}>
      {ui}
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  mocks.initialize.mockClear();
  mocks.render.mockReset();
  mocks.render.mockResolvedValue({ svg: '<svg data-mermaid-mock="true"></svg>' });
});

describe('MermaidBlock via MarkdownView', () => {
  it('renders a ```mermaid fence as a diagram (no code block)', async () => {
    const { container } = renderWithIntl(
      <MarkdownView content={'```mermaid\nflowchart TD\n  A-->B\n```'} />,
    );
    await waitFor(() => {
      expect(container.querySelector('[data-mermaid-mock]')).not.toBeNull();
    });
    expect(container.querySelector('pre')).toBeNull();
    expect(mocks.render).toHaveBeenCalledWith(expect.any(String), 'flowchart TD\n  A-->B');
    expect(mocks.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ securityLevel: 'strict', startOnLoad: false }),
    );
  });

  it('leaves non-mermaid fences as normal code blocks', async () => {
    const { container } = renderWithIntl(<MarkdownView content={'```js\nconst a = 1;\n```'} />);
    expect(container.querySelector('pre')).not.toBeNull();
    expect(container.querySelector('[data-mermaid-mock]')).toBeNull();
    expect(mocks.render).not.toHaveBeenCalled();
  });
});

describe('MermaidBlock error fallback', () => {
  it('shows the raw source with a subdued error line when rendering fails', async () => {
    mocks.render.mockRejectedValue(new Error('parse error'));
    const { container, getByText } = renderWithIntl(<MermaidBlock source={'broken -->'} />);
    await waitFor(() => {
      expect(getByText(MESSAGES.common.mermaidRenderError)).toBeInTheDocument();
    });
    // The raw source stays readable in the familiar code-block styling.
    expect(container.querySelector('pre code')?.textContent).toBe('broken -->');
    expect(container.querySelector('[data-mermaid-mock]')).toBeNull();
  });

  it('uses a unique render id per diagram', async () => {
    renderWithIntl(
      <>
        <MermaidBlock source={'flowchart TD\n  A'} />
        <MermaidBlock source={'flowchart TD\n  B'} />
      </>,
    );
    await waitFor(() => {
      expect(mocks.render).toHaveBeenCalledTimes(2);
    });
    const [idA] = mocks.render.mock.calls[0] as [string, string];
    const [idB] = mocks.render.mock.calls[1] as [string, string];
    expect(idA).not.toBe(idB);
  });
});

describe('extractMermaidSource', () => {
  const preNode = (className: string[], value: string) => ({
    type: 'element',
    tagName: 'pre',
    children: [
      {
        type: 'element',
        tagName: 'code',
        properties: { className },
        children: [{ type: 'text', value }],
      },
    ],
  });

  it('extracts the fence body for language-mermaid', () => {
    expect(extractMermaidSource(preNode(['language-mermaid'], 'graph TD\n  A-->B\n'))).toBe(
      'graph TD\n  A-->B',
    );
  });

  it('returns null for other languages and malformed nodes', () => {
    expect(extractMermaidSource(preNode(['language-ts'], 'const a = 1;\n'))).toBeNull();
    expect(extractMermaidSource({ type: 'element', tagName: 'pre', children: [] })).toBeNull();
    expect(extractMermaidSource(undefined)).toBeNull();
    expect(extractMermaidSource(null)).toBeNull();
  });
});

// NOTE: 2026-08-25. Diagrams must stay INSIDE the panel — no horizontal
// scrollbar — while remaining readable. mermaid fits by scaling the whole SVG
// uniformly, so at a fixed container width the only way to make text larger is
// to make the diagram narrower; raising the font just widens the nodes too.
describe('MermaidBlock sizing', () => {
  it('fits the diagram to the container instead of overflowing it', async () => {
    renderWithIntl(<MermaidBlock source="graph TD; A-->B;" />);
    await waitFor(() => expect(mocks.initialize).toHaveBeenCalled());

    const config = mocks.initialize.mock.calls[0][0] as {
      flowchart?: Record<string, unknown>;
    };
    expect(config.flowchart?.useMaxWidth).toBe(true);
  });

  it('narrows the diagram so fitting it scales the text down less', async () => {
    renderWithIntl(<MermaidBlock source="graph LR; A-->B;" />);
    await waitFor(() => expect(mocks.initialize).toHaveBeenCalled());

    const flowchart = (mocks.initialize.mock.calls[0][0] as { flowchart?: Record<string, number> })
      .flowchart;
    // mermaid's defaults: wrappingWidth 200, nodeSpacing 50, rankSpacing 50.
    expect(flowchart?.wrappingWidth).toBeLessThan(200);
    expect(flowchart?.nodeSpacing).toBeLessThan(50);
    expect(flowchart?.rankSpacing).toBeLessThan(50);
  });

  it('keeps a scroll fallback rather than clipping, for types that ignore useMaxWidth', async () => {
    const { container } = renderWithIntl(<MermaidBlock source="graph TD; A-->B;" />);
    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());

    const box = container.firstElementChild as HTMLElement;
    expect(box.className).toContain('overflow-x-auto');
    // `flex justify-center` would put an overflowing left edge out of reach.
    expect(box.className).not.toContain('justify-center');
    expect(box.className).not.toContain('overflow-hidden');
  });
});

// #1390: the SVG reaches dangerouslySetInnerHTML, so a sanitizer bypass in
// mermaid's own strict mode must not become script execution in the page.
describe('MermaidBlock sanitization', () => {
  it('strips scripts, event handlers and javascript: links but keeps labels', async () => {
    mocks.render.mockResolvedValue({
      svg:
        '<svg data-mermaid-mock="true" onload="alert(1)"><script>alert(2)</script>' +
        '<a href="javascript:alert(3)"><text>link</text></a>' +
        '<foreignObject><div><span class="nodeLabel">Start</span></div></foreignObject>' +
        '<image href="x" onerror="alert(4)"></image></svg>',
    });
    const { container } = renderWithIntl(<MermaidBlock source="flowchart TD\n  A-->B" />);
    await waitFor(() => {
      expect(container.querySelector('[data-mermaid-mock]')).not.toBeNull();
    });
    const html = container.innerHTML;
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/onload=|onerror=/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(container.querySelector('.nodeLabel')?.textContent).toBe('Start');
  });
});

// Task 2255 screen review: mermaid sizes each label box with `p { margin: 0 }`,
// but the markdown densities put `!important` margins on every descendant `p`,
// which pushed the text below its box and cut it off. jsdom has no layout, so
// this pins the overrides that out-rank them; the pixels were checked in a browser.
describe('MermaidBlock labels inside markdown text styles', () => {
  it.each(['document', 'chat', 'note'] as const)(
    'keeps %s paragraph spacing out of the diagram labels',
    async (density) => {
      mocks.render.mockResolvedValue({
        svg: '<svg data-mermaid-mock="true"><foreignObject><div><p>命令の取得</p></div></foreignObject></svg>',
      });
      const { container } = renderWithIntl(
        <MarkdownView content={'```mermaid\nflowchart LR\n  A-->B\n```'} density={density} />,
      );
      await waitFor(() => {
        expect(container.querySelector('foreignObject p')).not.toBeNull();
      });
      const holder = container.querySelector('svg')?.parentElement;
      expect(holder?.className).toContain('[&_foreignObject_p]:!m-0');
      expect(holder?.className).toContain('[&_foreignObject_p]:!leading-[1.5]');
    },
  );
});
