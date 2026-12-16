/**
 * ScreenMockChooser.test
 *
 * Component tests for the mock chooser: one mock shown large in a sandboxed iframe,
 * switching between the three, choosing one, blocked states, reset on a new round and
 * the locked state while submitting. Asking for a redo is covered in
 * ScreenMockChooser.default-view.test.tsx.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ScreenMockChooser } from './ScreenMockChooser';
import type { ScreenMockItem } from './screen-mock-payload';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));

const MOCKS: ScreenMockItem[] = [1, 2, 3].map((n) => ({
  id: `mock-${n}`,
  summary: `狙い${n}`,
  html: `<p>日本語の案 ${n}</p>`,
}));

const flush = () => act(async () => {});

async function setup(over: Partial<React.ComponentProps<typeof ScreenMockChooser>> = {}) {
  const onSubmit = vi.fn();
  const utils = render(
    <ScreenMockChooser
      questionId="screen-mock-r1"
      mocks={MOCKS}
      submitting={false}
      onSubmit={onSubmit}
      {...over}
    />,
  );
  await flush();
  return { onSubmit, ...utils };
}

// Shows a mock large the way a person does: through its tab.
const open = (id: string) => fireEvent.click(screen.getByTestId(`screen-mock-viewer-tab-${id}`));
const viewer = () => screen.getByTestId('screen-mock-viewer');
const viewerFrame = () =>
  viewer().querySelector('[data-testid="screen-mock-viewer-frame"]') as HTMLIFrameElement;
const selectButton = () => screen.getByTestId('screen-mock-viewer-select') as HTMLButtonElement;

describe('ScreenMockChooser', () => {
  it('shows one mock large, never the three side by side', async () => {
    const { container } = await setup();
    expect(container.querySelectorAll('iframe')).toHaveLength(1);
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 1</p>');
    expect(viewer().textContent).toContain('position|1|3');
    expect(viewer().textContent).toContain('狙い2');
    expect(screen.queryByTestId('screen-mock-choice-mock-1')).toBeNull();
    expect(screen.queryByTestId('screen-mock-submit')).toBeNull();
  });

  it.each([0, 2, 4])('blocks selection when mock count is %i', async (n) => {
    const mocks = Array.from({ length: n }, (_, i) => ({ ...MOCKS[0], id: `mock-${i + 1}` }));
    const { container, onSubmit } = await setup({ mocks });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(container.querySelectorAll('iframe')).toHaveLength(0);
    expect(screen.queryByTestId('screen-mock-viewer-select')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(['decode', 'empty_html', 'invalid_json', 'round_mismatch'] as const)(
    'blocks when %s is reported by the caller',
    async (blockedReason) => {
      const { container } = await setup({ blockedReason });
      expect(screen.getByRole('alert').textContent).toContain(`blocked.${blockedReason}`);
      expect(container.querySelectorAll('iframe')).toHaveLength(0);
      expect(screen.queryByTestId('screen-mock-viewer-select')).toBeNull();
    },
  );

  it('resets the shown mock and the reason when the round changes', async () => {
    const { rerender } = await setup();
    open('mock-3');
    fireEvent.change(screen.getByTestId('screen-mock-viewer-reason'), {
      target: { value: '理由' },
    });
    const next = { questionId: 'screen-mock-r2', mocks: MOCKS, submitting: false };
    rerender(<ScreenMockChooser {...next} onSubmit={vi.fn()} />);
    await flush();
    expect((screen.getByTestId('screen-mock-viewer-reason') as HTMLTextAreaElement).value).toBe('');
    expect(viewer().textContent).toContain('position|1|3');
    expect(viewer().textContent).toContain('currentChoiceNone');
  });

  it('selecting submits the shown mock with its id', async () => {
    const { onSubmit } = await setup({ questionId: 'screen-mock-r3' });
    open('mock-2');
    fireEvent.click(selectButton());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('chosenAnswer|mock-2|狙い2', [
      { questionId: 'screen-mock-r3', selectedKey: 'mock-2' },
    ]);
    expect(viewer().textContent).toContain('currentChoice|2');
  });

  it('select submits once on repeated clicks', async () => {
    const { onSubmit } = await setup();
    fireEvent.click(selectButton());
    fireEvent.click(selectButton());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('every control is disabled while submitting', async () => {
    const { onSubmit } = await setup({ submitting: true });
    expect(selectButton().disabled).toBe(true);
    expect((screen.getByTestId('screen-mock-viewer-reason') as HTMLTextAreaElement).disabled).toBe(
      true,
    );
    fireEvent.click(selectButton());
    fireEvent.click(screen.getByTestId('screen-mock-viewer-reject'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('lets the iframe run scripts without sharing the page origin', async () => {
    await setup();
    expect(viewerFrame().getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('keeps every enabled control reachable by Tab', async () => {
    await setup();
    open('mock-2');
    const stops = Array.from(viewer().querySelectorAll<HTMLElement>('button')).filter(
      (b) => !(b as HTMLButtonElement).disabled,
    );
    stops.forEach((b) => expect(b.tabIndex).toBeGreaterThanOrEqual(0));
    expect(stops).toContain(selectButton());
  });

  it('re-enables the send after a failed submit', async () => {
    const onSubmit = vi.fn();
    const props = { questionId: 'screen-mock-r1', mocks: MOCKS, onSubmit };
    const { rerender } = await setup({ onSubmit });
    fireEvent.click(selectButton());
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-2'));
    rerender(<ScreenMockChooser {...props} submitting />);
    rerender(<ScreenMockChooser {...props} submitting={false} />);
    fireEvent.click(selectButton());
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it('switches with arrow keys, and Escape leaves the viewer in place', async () => {
    await setup();
    open('mock-2');
    fireEvent.keyDown(viewer(), { key: 'ArrowRight' });
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 3</p>');
    fireEvent.keyDown(viewer(), { key: 'ArrowLeft' });
    fireEvent.keyDown(viewer(), { key: 'ArrowLeft' });
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 1</p>');
    fireEvent.keyDown(viewer(), { key: 'Escape' });
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 1</p>');
  });

  it('switches with arrows even when focus rests on the body', async () => {
    await setup();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 2</p>');
  });

  it('viewer does not wrap at the first mock', async () => {
    await setup();
    open('mock-1');
    fireEvent.keyDown(viewer(), { key: 'ArrowLeft' });
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 1</p>');
    expect((screen.getByTestId('screen-mock-viewer-prev') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('viewer does not wrap at the last mock', async () => {
    await setup();
    open('mock-3');
    fireEvent.keyDown(viewer(), { key: 'ArrowRight' });
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 3</p>');
    expect((screen.getByTestId('screen-mock-viewer-next') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('navigating swaps the iframe srcdoc via tabs and marks the current one', async () => {
    await setup();
    open('mock-1');
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-3'));
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 3</p>');
    expect(screen.getByTestId('screen-mock-viewer-tab-mock-3').getAttribute('aria-current')).toBe(
      'true',
    );
    fireEvent.click(screen.getByTestId('screen-mock-viewer-prev'));
    expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 2</p>');
  });

  it('chooses with the Enter key on the choose button and sends the usual shape', async () => {
    const { onSubmit } = await setup({ questionId: 'screen-mock-r4' });
    open('mock-3');
    fireEvent.keyDown(selectButton(), { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('chosenAnswer|mock-3|狙い3', [
      { questionId: 'screen-mock-r4', selectedKey: 'mock-3' },
    ]);
  });

  it('puts the inert iframe, out of the Tab order, inside an outer scroll box', async () => {
    await setup();
    const frame = viewerFrame();
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(frame.tabIndex).toBe(-1);
    const box = screen.getByTestId('screen-mock-viewer-scroll');
    expect(box.contains(frame)).toBe(true);
    expect(box.className).toContain('overflow-auto');
    expect(box.className).toContain('max-h-');
    expect(box.tabIndex).toBe(0);
  });

  it('every iframe is sandboxed without same-origin, on open and after switching', async () => {
    const { container } = await setup();
    const allScriptOnly = () => {
      const frames = Array.from(container.querySelectorAll('iframe'));
      expect(frames).toHaveLength(1);
      frames.forEach((f) => expect(f.getAttribute('sandbox')).toBe('allow-scripts'));
    };
    allScriptOnly();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-next'));
    allScriptOnly();
    fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-3'));
    allScriptOnly();
  });

  it('lengthens the iframe one page each time the reader reaches the bottom', async () => {
    await setup();
    open('mock-1');
    const box = screen.getByTestId('screen-mock-viewer-scroll');
    const height = () => viewerFrame().style.height;
    expect(height()).toBe('1200px');
    Object.defineProperty(box, 'clientHeight', { value: 510, configurable: true });
    Object.defineProperty(box, 'scrollHeight', { value: 1200, configurable: true });
    box.scrollTop = 100;
    fireEvent.scroll(box); // far from the bottom: no growth
    expect(height()).toBe('1200px');
    box.scrollTop = 690;
    fireEvent.scroll(box); // exactly at the bottom: one more page
    expect(height()).toBe('2400px');
    box.scrollTop = 689 - 80; // just outside the 80px margin
    fireEvent.scroll(box);
    expect(height()).toBe('2400px');
  });

  // Table of orders after a send while the parent has not flipped `submitting` yet:
  // none of them may produce a second onSubmit.
  it.each([
    {
      name: 'the current mock tab then choose again',
      after: () => fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-1')),
    },
    {
      name: 'another mock tab then choose',
      after: () => fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-3')),
    },
    {
      name: 'next button then choose',
      after: () => fireEvent.click(screen.getByTestId('screen-mock-viewer-next')),
    },
    {
      name: 'arrow key then choose',
      after: () => fireEvent.keyDown(document.body, { key: 'ArrowRight' }),
    },
    {
      name: 'a reason then the redo button',
      after: () => {
        fireEvent.change(screen.getByTestId('screen-mock-viewer-reason'), {
          target: { value: '理由' },
        });
        fireEvent.click(screen.getByTestId('screen-mock-viewer-reject'));
      },
    },
  ])('sends once after $name', async ({ after }) => {
    const { onSubmit } = await setup();
    fireEvent.click(selectButton());
    after();
    fireEvent.click(selectButton());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
