/**
 * ScreenMockChooser.test
 *
 * Component tests for the three-mock chooser: sandboxed iframes, choosing a
 * mock, "none of these" with a mandatory reason, blocked states, reset on a
 * new round and the locked state while submitting.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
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
      startInList
      {...over}
    />,
  );
  await flush();
  return { onSubmit, ...utils };
}

const submitButton = () => screen.getByTestId('screen-mock-submit') as HTMLButtonElement;

describe('ScreenMockChooser', () => {
  it('renders three sandboxed iframes side by side', async () => {
    const { container } = await setup();
    const frames = container.querySelectorAll('iframe');
    expect(frames).toHaveLength(3);
    frames.forEach((f, i) => {
      expect(f.getAttribute('sandbox')).toBe('');
      expect(f.getAttribute('srcdoc')).toBe(`<p>日本語の案 ${i + 1}</p>`);
    });
    expect(screen.getByText('狙い2')).toBeTruthy();
  });

  it.each([0, 2, 4])('blocks selection when mock count is %i', async (n) => {
    const mocks = Array.from({ length: n }, (_, i) => ({ ...MOCKS[0], id: `mock-${i + 1}` }));
    const { container, onSubmit } = await setup({ mocks });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(container.querySelectorAll('iframe')).toHaveLength(0);
    expect(screen.queryByTestId('screen-mock-submit')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(['decode', 'empty_html', 'invalid_json', 'round_mismatch'] as const)(
    'blocks when %s is reported by the caller',
    async (blockedReason) => {
      const { container } = await setup({ blockedReason });
      expect(screen.getByRole('alert').textContent).toContain(`blocked.${blockedReason}`);
      expect(container.querySelectorAll('iframe')).toHaveLength(0);
      expect(screen.queryByTestId('screen-mock-submit')).toBeNull();
    },
  );

  it('disables submit until a choice is made', async () => {
    const { onSubmit } = await setup();
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(submitButton());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits the chosen mock with its id', async () => {
    const { onSubmit } = await setup({ questionId: 'screen-mock-r3' });
    fireEvent.click(screen.getByTestId('screen-mock-choice-mock-2'));
    expect(submitButton().disabled).toBe(false);
    fireEvent.click(submitButton());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('chosenAnswer|mock-2|狙い2', [
      { questionId: 'screen-mock-r3', selectedKey: 'mock-2' },
    ]);
  });

  it.each(['', '   ', '　　', ' 　 '])(
    'blocks none-of-these with empty or blank reason (%j)',
    async (reason) => {
      const { onSubmit } = await setup();
      fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
      fireEvent.change(screen.getByTestId('screen-mock-reason'), { target: { value: reason } });
      expect(submitButton().disabled).toBe(true);
      fireEvent.click(submitButton());
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it('shows the reason field only after none-of-these is chosen', async () => {
    await setup();
    expect(screen.queryByTestId('screen-mock-reason')).toBeNull();
    fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
    expect(screen.getByTestId('screen-mock-reason')).toBeTruthy();
  });

  it('submits none with the trimmed reason only', async () => {
    const { onSubmit } = await setup();
    fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
    fireEvent.change(screen.getByTestId('screen-mock-reason'), {
      target: { value: '　 一覧を上にしたい \n' },
    });
    fireEvent.click(submitButton());
    expect(onSubmit).toHaveBeenCalledWith('一覧を上にしたい', [
      { questionId: 'screen-mock-r1', selectedKey: 'none' },
    ]);
  });

  it('resets selection when round changes', async () => {
    const { rerender } = await setup();
    fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
    fireEvent.change(screen.getByTestId('screen-mock-reason'), { target: { value: '理由' } });
    const next = { questionId: 'screen-mock-r2', mocks: MOCKS, submitting: false };
    rerender(<ScreenMockChooser {...next} onSubmit={vi.fn()} startInList />);
    await flush();
    expect(screen.queryByTestId('screen-mock-reason')).toBeNull();
    expect(submitButton().disabled).toBe(true);
  });

  it('disables controls while submitting', async () => {
    const { onSubmit } = await setup({ submitting: true });
    expect((screen.getByTestId('screen-mock-choice-mock-1') as HTMLInputElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId('screen-mock-choice-none') as HTMLInputElement).disabled).toBe(true);
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(submitButton());
    expect(onSubmit).not.toHaveBeenCalled();
  });
  describe('large viewer', () => {
    const open = (id: string) => fireEvent.click(screen.getByTestId(`screen-mock-open-${id}`));
    const viewer = () => screen.getByTestId('screen-mock-viewer');
    const viewerFrame = () =>
      viewer().querySelector('[data-testid="screen-mock-viewer-frame"]') as HTMLIFrameElement;

    it('opens one mock large and returns to the three on back', async () => {
      const { container } = await setup();
      open('mock-2');
      expect(container.querySelectorAll('[data-testid="screen-mock-viewer-frame"]')).toHaveLength(
        1,
      );
      expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 2</p>');
      expect(viewer().textContent).toContain('position|2|3');
      fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
      expect(screen.queryByTestId('screen-mock-viewer')).toBeNull();
      expect(container.querySelectorAll('iframe')).toHaveLength(3);
    });

    it('closing the viewer keeps the choice', async () => {
      await setup();
      fireEvent.click(screen.getByTestId('screen-mock-choice-mock-3'));
      open('mock-1');
      fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
      expect((screen.getByTestId('screen-mock-choice-mock-3') as HTMLInputElement).checked).toBe(
        true,
      );
      expect((screen.getByTestId('screen-mock-choice-mock-1') as HTMLInputElement).checked).toBe(
        false,
      );
    });

    it('opening does not change the radio selection', async () => {
      await setup();
      open('mock-2');
      fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
      expect((screen.getByTestId('screen-mock-choice-mock-2') as HTMLInputElement).checked).toBe(
        false,
      );
      expect(submitButton().disabled).toBe(true);
    });

    it('selecting in the viewer submits the same shape as the list', async () => {
      const { onSubmit } = await setup({ questionId: 'screen-mock-r3' });
      open('mock-2');
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith('chosenAnswer|mock-2|狙い2', [
        { questionId: 'screen-mock-r3', selectedKey: 'mock-2' },
      ]);
    });

    it('viewer select submits once on repeated clicks', async () => {
      const { onSubmit } = await setup();
      open('mock-1');
      const btn = screen.getByTestId('screen-mock-viewer-select');
      fireEvent.click(btn);
      fireEvent.click(btn);
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('selecting in viewer overrides none', async () => {
      const { onSubmit } = await setup();
      fireEvent.click(screen.getByTestId('screen-mock-choice-none'));
      fireEvent.change(screen.getByTestId('screen-mock-reason'), { target: { value: '理由' } });
      open('mock-3');
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      expect(onSubmit).toHaveBeenCalledWith('chosenAnswer|mock-3|狙い3', [
        { questionId: 'screen-mock-r1', selectedKey: 'mock-3' },
      ]);
    });

    it('viewer select is disabled while submitting', async () => {
      const { onSubmit } = await setup({ submitting: true });
      open('mock-1');
      const btn = screen.getByTestId('screen-mock-viewer-select') as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      fireEvent.click(btn);
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('lets the viewer iframe run scripts without sharing the page origin', async () => {
      await setup();
      open('mock-1');
      expect(viewerFrame().getAttribute('sandbox')).toBe('allow-scripts');
    });

    it('opens from a focusable native button and focuses the viewer heading', async () => {
      await setup();
      const btn = screen.getByTestId('screen-mock-open-mock-2') as HTMLButtonElement;
      // NOTE: jsdom does not turn Enter into click; a native enabled button does that in browsers.
      expect(btn.tagName).toBe('BUTTON');
      expect(btn.type).toBe('button');
      expect(btn.disabled).toBe(false);
      expect(btn.tabIndex).toBeGreaterThanOrEqual(0);
      btn.focus();
      expect(document.activeElement).toBe(btn);
      fireEvent.click(btn);
      expect(document.activeElement).toBe(screen.getByTestId('screen-mock-viewer-heading'));
    });

    it('keeps every viewer control reachable by Tab, with choose last', async () => {
      await setup();
      fireEvent.click(screen.getByTestId('screen-mock-open-mock-1'));
      const stops = Array.from(viewer().querySelectorAll<HTMLElement>('button')).filter(
        (b) => !(b as HTMLButtonElement).disabled,
      );
      stops.forEach((b) => expect(b.tabIndex).toBeGreaterThanOrEqual(0));
      expect(stops[0]).toBe(screen.getByTestId('screen-mock-viewer-back'));
      expect(stops[stops.length - 1]).toBe(screen.getByTestId('screen-mock-viewer-select'));
    });

    it('re-enables the viewer send after a failed submit', async () => {
      const onSubmit = vi.fn();
      const props = { questionId: 'screen-mock-r1', mocks: MOCKS, onSubmit };
      const { rerender } = await setup({ onSubmit });
      fireEvent.click(screen.getByTestId('screen-mock-open-mock-1'));
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      rerender(<ScreenMockChooser {...props} submitting />);
      rerender(<ScreenMockChooser {...props} submitting={false} />);
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      expect(onSubmit).toHaveBeenCalledTimes(2);
    });

    it('switches with arrow keys, closes with Escape and returns focus to the opener', async () => {
      await setup();
      const btn = screen.getByTestId('screen-mock-open-mock-2');
      btn.focus();
      fireEvent.click(btn);
      fireEvent.keyDown(viewer(), { key: 'ArrowRight' });
      expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 3</p>');
      fireEvent.keyDown(viewer(), { key: 'ArrowLeft' });
      fireEvent.keyDown(viewer(), { key: 'ArrowLeft' });
      expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 1</p>');
      fireEvent.keyDown(viewer(), { key: 'Escape' });
      expect(screen.queryByTestId('screen-mock-viewer')).toBeNull();
      // Focus returns to the button that opened the viewer first.
      expect(document.activeElement).toBe(screen.getByTestId('screen-mock-open-mock-2'));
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

    it('shows the current choice number inside the viewer', async () => {
      await setup();
      expect(within(document.body).queryByTestId('screen-mock-viewer')).toBeNull();
      fireEvent.click(screen.getByTestId('screen-mock-choice-mock-2'));
      open('mock-1');
      expect(viewer().textContent).toContain('currentChoice|2');
    });

    it('opens with the Enter key on the open button', async () => {
      await setup();
      const btn = screen.getByTestId('screen-mock-open-mock-2');
      btn.focus();
      fireEvent.keyDown(btn, { key: 'Enter' });
      expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 2</p>');
      expect(document.activeElement).toBe(screen.getByTestId('screen-mock-viewer-heading'));
    });

    it('chooses with the Enter key on the choose button and sends the usual shape', async () => {
      const { onSubmit } = await setup({ questionId: 'screen-mock-r4' });
      fireEvent.keyDown(screen.getByTestId('screen-mock-open-mock-3'), { key: 'Enter' });
      fireEvent.keyDown(screen.getByTestId('screen-mock-viewer-select'), { key: 'Enter' });
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith('chosenAnswer|mock-3|狙い3', [
        { questionId: 'screen-mock-r4', selectedKey: 'mock-3' },
      ]);
    });

    it('keeps the viewer iframe out of the Tab order', async () => {
      await setup();
      fireEvent.keyDown(screen.getByTestId('screen-mock-open-mock-1'), { key: 'Enter' });
      const frame = viewerFrame();
      expect(frame.tabIndex).toBe(-1);
    });

    // Moves focus like the browser's Tab: next enabled, tabbable element after the active one.
    const tabForward = () => {
      const from = document.activeElement as HTMLElement;
      const next = Array.from(document.querySelectorAll<HTMLElement>('button, input, textarea'))
        .filter((el) => !(el as HTMLButtonElement).disabled && el.tabIndex >= 0)
        .find((el) => from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (!next) throw new Error('no next tab stop');
      next.focus();
      return next;
    };

    it('reaches the choose button with Tab from the heading and chooses with Enter', async () => {
      const { onSubmit } = await setup({ questionId: 'screen-mock-r5' });
      fireEvent.keyDown(screen.getByTestId('screen-mock-open-mock-1'), { key: 'Enter' });
      expect(document.activeElement).toBe(screen.getByTestId('screen-mock-viewer-heading'));
      const select = screen.getByTestId('screen-mock-viewer-select');
      for (let i = 0; i < 10 && document.activeElement !== select; i++) tabForward();
      expect(document.activeElement).toBe(select);
      fireEvent.keyDown(select, { key: 'Enter' });
      expect(onSubmit).toHaveBeenCalledWith('chosenAnswer|mock-1|狙い1', [
        { questionId: 'screen-mock-r5', selectedKey: 'mock-1' },
      ]);
    });

    it('closes with Escape and switches with arrows even when focus rests on the body', async () => {
      await setup();
      fireEvent.click(screen.getByTestId('screen-mock-open-mock-1'));
      (document.activeElement as HTMLElement).blur();
      expect(document.activeElement).toBe(document.body);
      fireEvent.keyDown(document.body, { key: 'ArrowRight' });
      expect(viewerFrame().getAttribute('srcdoc')).toContain('<p>日本語の案 2</p>');
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByTestId('screen-mock-viewer')).toBeNull();
    });

    it('puts the inert iframe inside an outer scroll box', async () => {
      await setup();
      fireEvent.click(screen.getByTestId('screen-mock-open-mock-1'));
      const frame = viewerFrame();
      expect(frame.hasAttribute('inert')).toBe(true);
      expect(frame.tabIndex).toBe(-1);
      const box = screen.getByTestId('screen-mock-viewer-scroll');
      expect(box.contains(frame)).toBe(true);
      expect(box.className).toContain('overflow-auto');
      expect(box.className).toContain('max-h-');
    });

    it('every iframe in the viewer is sandboxed without same-origin, on open and after switching', async () => {
      const { container } = await setup();
      const allEmpty = () => {
        const frames = Array.from(container.querySelectorAll('iframe'));
        expect(frames).toHaveLength(1);
        frames.forEach((f) => expect(f.getAttribute('sandbox')).toBe('allow-scripts'));
      };
      open('mock-1');
      allEmpty();
      fireEvent.click(screen.getByTestId('screen-mock-viewer-next'));
      allEmpty();
      fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-3'));
      allEmpty();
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

    it('makes the scroll box keyboard reachable', async () => {
      await setup();
      open('mock-1');
      expect(screen.getByTestId('screen-mock-viewer-scroll').tabIndex).toBe(0);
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
        name: 'back to the list, open again, choose',
        after: () => {
          fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
          fireEvent.click(screen.getByTestId('screen-mock-open-mock-1'));
        },
      },
      {
        name: 'back to the list and press the list submit button',
        after: () => {
          fireEvent.click(screen.getByTestId('screen-mock-viewer-back'));
          fireEvent.click(submitButton());
        },
      },
    ])('sends once after $name', async ({ after }) => {
      const { onSubmit } = await setup();
      open('mock-1');
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      after();
      const select = screen.queryByTestId('screen-mock-viewer-select');
      if (select) fireEvent.click(select);
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('allows a new send once submitting went true then false again', async () => {
      const onSubmit = vi.fn();
      const props = { questionId: 'screen-mock-r1', mocks: MOCKS, onSubmit };
      const { rerender } = await setup({ onSubmit });
      open('mock-1');
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      fireEvent.click(screen.getByTestId('screen-mock-viewer-tab-mock-2'));
      rerender(<ScreenMockChooser {...props} submitting />);
      rerender(<ScreenMockChooser {...props} submitting={false} />);
      fireEvent.click(screen.getByTestId('screen-mock-viewer-select'));
      expect(onSubmit).toHaveBeenCalledTimes(2);
    });
  });
});
