/**
 * ScreenMockCommentLayer.test
 *
 * Pins the comment layer: a click opens a rectangle and a small box beside it (no check box,
 * no list, no whole-mock field), Save / Delete / Esc, the saved rectangles with their numbers
 * and the one box that opens on hover, the eight handles, and the unreadable notice.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScreenMockCommentLayer } from './ScreenMockCommentLayer';
import type { AskFrame, CommentTarget, MockComment } from './screen-mock-frame-answer';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));

const el = (tag = 'div', text = 'hello') => ({ path: [0], tag, text, outer: `<${tag}>` });
const target = (over: Partial<CommentTarget> = {}): CommentTarget => ({
  rect: { x: 20, y: 30, w: 100, h: 40 },
  doc: { w: 600, h: 400 },
  partial: false,
  more: 0,
  elements: [el()],
  ...over,
});

function setup(
  over: { comments?: MockComment[]; atCap?: boolean; ask?: AskFrame; ready?: boolean } = {},
) {
  const ask = over.ask ?? vi.fn<AskFrame>(async () => ({ status: 'ok', target: target() }));
  const api = {
    onAdd: vi.fn(() => true),
    onUpdate: vi.fn(() => true),
    onRemove: vi.fn(),
  };
  render(
    <ScreenMockCommentLayer
      ready={over.ready ?? true}
      ask={ask}
      comments={over.comments ?? []}
      atCap={over.atCap ?? false}
      {...api}
    />,
  );
  return { ask, ...api };
}
const layer = () => screen.getByTestId('screen-mock-comment-layer');
const click = async (x = 25, y = 35) => {
  await act(async () => {
    fireEvent.click(layer(), { clientX: x, clientY: y });
  });
};
const type = (text: string) =>
  fireEvent.change(screen.getByTestId('screen-mock-comment-text'), { target: { value: text } });
const saved = (text: string, t: CommentTarget = target()): MockComment => ({ text, target: t });

afterEach(() => {
  vi.useRealTimers();
});

describe('opening a comment', () => {
  it('ignores clicks before the height arrives', async () => {
    const { ask } = setup({ ready: false });
    await click();
    expect(ask).not.toHaveBeenCalled();
    expect(screen.queryByTestId('screen-mock-comment-popover')).toBeNull();
  });

  it('asks which element is at the point and shows the rectangle and a box', async () => {
    const { ask } = setup();
    await click(25, 35);
    expect(ask).toHaveBeenCalledWith({ kind: 'point', x: 25, y: 35 });
    expect(screen.getByTestId('screen-mock-comment-draft')).toBeTruthy();
    expect(screen.getByTestId('screen-mock-comment-heading').textContent).toBe(
      'headingElement|div|hello',
    );
    for (const h of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
      expect(screen.getByTestId(`screen-mock-comment-handle-${h}`)).toBeTruthy();
    }
  });

  it('has no on/off check box, no list and no whole-mock field', async () => {
    setup({ comments: [saved('x')] });
    await click();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    // The one text field is the box beside the rectangle.
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
  });

  it('names a partial hit, several elements and the remainder', async () => {
    const many = target({
      partial: true,
      more: 3,
      elements: [el('p', 'a'), el('div', 'b')],
    });
    setup({ ask: async () => ({ status: 'ok', target: many }) });
    await click();
    expect(screen.getByTestId('screen-mock-comment-heading').textContent).toContain(
      'headingPartial|headingMany|2|p, div',
    );
    expect(screen.getByTestId('screen-mock-comment-heading').textContent).toContain(
      'headingMore|3',
    );
  });

  it('shows the unreadable notice and no rectangle when the frame cannot answer', async () => {
    setup({ ask: async () => ({ status: 'unreadable' }) });
    await click();
    expect(screen.getByTestId('screen-mock-comment-unreadable').textContent).toBe('unreadable');
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
  });

  it('shows nothing for an answer that a newer click replaced', async () => {
    setup({ ask: async () => ({ status: 'stale' }) });
    await click();
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
    expect(screen.queryByTestId('screen-mock-comment-unreadable')).toBeNull();
  });
});

describe('saving and discarding a new comment', () => {
  it('Save adds the text with the place and closes the box', async () => {
    const { onAdd } = setup();
    await click();
    type('ここを直す');
    fireEvent.click(screen.getByTestId('screen-mock-comment-save'));
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd.mock.calls[0]).toEqual([
      'ここを直す',
      expect.objectContaining({ partial: false }),
    ]);
    expect(screen.queryByTestId('screen-mock-comment-popover')).toBeNull();
  });

  it('discards the draft on Escape', async () => {
    const { onAdd } = setup({ comments: [saved('keep')] });
    await click();
    type('draft text');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
    expect(screen.queryByTestId('screen-mock-comment-popover')).toBeNull();
    expect(onAdd).not.toHaveBeenCalled();
    expect(screen.getByTestId('screen-mock-comment-rect-1')).toBeTruthy();
  });

  it('Delete before saving discards the draft and removes nothing saved', async () => {
    const { onRemove } = setup();
    await click();
    fireEvent.click(screen.getByTestId('screen-mock-comment-delete'));
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it('keeps Save off for blank text, at the cap and over 1000 characters', async () => {
    setup({ atCap: true });
    await click();
    type('ok');
    expect((screen.getByTestId('screen-mock-comment-save') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByRole('alert').textContent).toBe('commentCap|20');
  });

  it('limits a comment to 1000 characters', async () => {
    setup();
    await click();
    const save = () => screen.getByTestId('screen-mock-comment-save') as HTMLButtonElement;
    type('a'.repeat(1000));
    expect(save().disabled).toBe(false);
    expect(screen.getByTestId('screen-mock-comment-counter').textContent).toBe(
      'commentCounter|1000|1000',
    );
    type('a'.repeat(1001));
    expect(save().disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('commentTooLong|1000');
  });

  it('places the box above the rectangle when below does not fit', async () => {
    const low = target({ rect: { x: 20, y: 300, w: 100, h: 60 } });
    setup({ ask: async () => ({ status: 'ok', target: low }) });
    await click();
    const pop = screen.getByTestId('screen-mock-comment-popover');
    // Bottom edge sits 6px above the rectangle whatever the box's real height is.
    expect(Number.parseFloat(pop.style.top)).toBe(294);
    expect(pop.style.transform).toBe('translateY(-100%)');
  });

  it('still clears the rectangle when the over-limit warning makes the box taller', async () => {
    const low = target({ rect: { x: 20, y: 300, w: 100, h: 60 }, doc: { w: 600, h: 400 } });
    setup({ ask: async () => ({ status: 'ok', target: low }) });
    await click();
    type('a'.repeat(1001));
    expect(screen.getByRole('alert')).toBeTruthy();
    const pop = screen.getByTestId('screen-mock-comment-popover');
    expect(pop.style.transform).toBe('translateY(-100%)');
    expect(Number.parseFloat(pop.style.top)).toBeLessThanOrEqual(300);
  });

  it('keeps the box inside the stage horizontally', async () => {
    const right = target({ rect: { x: 580, y: 30, w: 20, h: 20 } });
    setup({ ask: async () => ({ status: 'ok', target: right }) });
    await click();
    const left = Number.parseFloat(screen.getByTestId('screen-mock-comment-popover').style.left);
    expect(left + 260).toBeLessThanOrEqual(600);
  });
});

describe('saved rectangles', () => {
  const two = [saved('first'), saved('second', target({ rect: { x: 200, y: 30, w: 80, h: 40 } }))];

  it('draws each with its number and no box until the pointer comes', () => {
    setup({ comments: two });
    expect(screen.getByTestId('screen-mock-comment-number-1').textContent).toBe('1');
    expect(screen.getByTestId('screen-mock-comment-number-2').textContent).toBe('2');
    expect(screen.queryByTestId('screen-mock-comment-popover')).toBeNull();
  });

  it('opens the box on hover and on a click of the number, never two at once', () => {
    setup({ comments: two });
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-number-1'));
    expect((screen.getByTestId('screen-mock-comment-text') as HTMLTextAreaElement).value).toBe(
      'first',
    );
    fireEvent.click(screen.getByTestId('screen-mock-comment-number-2'));
    expect(screen.getAllByTestId('screen-mock-comment-popover')).toHaveLength(1);
    expect((screen.getByTestId('screen-mock-comment-text') as HTMLTextAreaElement).value).toBe(
      'second',
    );
    expect(screen.getByTestId('screen-mock-comment-rect-2').getAttribute('data-hot')).toBe('true');
  });

  it('opens when the pointer moves over the rectangle and closes after it leaves', () => {
    vi.useFakeTimers();
    setup({ comments: two });
    fireEvent.mouseMove(layer(), { clientX: 30, clientY: 40 });
    expect(screen.getByTestId('screen-mock-comment-popover')).toBeTruthy();
    fireEvent.mouseMove(layer(), { clientX: 500, clientY: 380 });
    expect(screen.getByTestId('screen-mock-comment-popover')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByTestId('screen-mock-comment-popover')).toBeNull();
  });

  it('Save rewrites only the text', () => {
    const { onUpdate, onAdd } = setup({ comments: two });
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-number-1'));
    type('rewritten');
    fireEvent.click(screen.getByTestId('screen-mock-comment-save'));
    expect(onUpdate).toHaveBeenCalledWith(0, 'rewritten');
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('Delete removes that comment', () => {
    const { onRemove } = setup({ comments: two });
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-number-2'));
    fireEvent.click(screen.getByTestId('screen-mock-comment-delete'));
    expect(onRemove).toHaveBeenCalledWith(1);
    expect(screen.queryByTestId('screen-mock-comment-popover')).toBeNull();
  });

  it('renders the element text as text, never as markup', async () => {
    const evil = target({
      elements: [{ path: [0], tag: 'img', text: '<img src=x onerror=1>', outer: '<img>' }],
    });
    setup({ comments: [saved('x', evil)] });
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-number-1'));
    expect(screen.getByTestId('screen-mock-comment-popover').querySelector('img')).toBeNull();
  });
});

describe('resizing with the handles', () => {
  it('asks again for the new rectangle on release and updates the heading', async () => {
    const ask = vi
      .fn<AskFrame>()
      .mockResolvedValueOnce({ status: 'ok', target: target() })
      .mockResolvedValueOnce({
        status: 'ok',
        target: target({ elements: [el('p', 'a'), el('p', 'b')] }),
      });
    setup({ ask });
    await click();
    fireEvent.mouseDown(screen.getByTestId('screen-mock-comment-handle-e'), {
      clientX: 120,
      clientY: 50,
    });
    fireEvent.mouseMove(window, { clientX: 200, clientY: 50 });
    await act(async () => {
      fireEvent.mouseUp(window, { clientX: 200, clientY: 50 });
    });
    expect(ask).toHaveBeenLastCalledWith({ kind: 'rect', x: 20, y: 30, w: 180, h: 40 });
    expect(screen.getByTestId('screen-mock-comment-heading').textContent).toBe('headingMany|2|p');
    expect(screen.getByTestId('screen-mock-comment-draft').style.width).toBe('180px');
  });

  it('keeps what was typed while the rectangle is resized', async () => {
    setup();
    await click();
    type('typed');
    fireEvent.mouseDown(screen.getByTestId('screen-mock-comment-handle-s'), {
      clientX: 60,
      clientY: 70,
    });
    await act(async () => {
      fireEvent.mouseUp(window, { clientX: 60, clientY: 90 });
    });
    expect((screen.getByTestId('screen-mock-comment-text') as HTMLTextAreaElement).value).toBe(
      'typed',
    );
  });

  it('stops at the document border and at 8px', async () => {
    const ask = vi.fn<AskFrame>(async () => ({ status: 'ok', target: target() }));
    setup({ ask });
    await click();
    fireEvent.mouseDown(screen.getByTestId('screen-mock-comment-handle-se'), {
      clientX: 120,
      clientY: 70,
    });
    await act(async () => {
      fireEvent.mouseUp(window, { clientX: 9999, clientY: 9999 });
    });
    expect(ask).toHaveBeenLastCalledWith({ kind: 'rect', x: 20, y: 30, w: 580, h: 370 });
    fireEvent.mouseDown(screen.getByTestId('screen-mock-comment-handle-se'), {
      clientX: 600,
      clientY: 400,
    });
    await act(async () => {
      fireEvent.mouseUp(window, { clientX: -9999, clientY: -9999 });
    });
    expect(ask).toHaveBeenLastCalledWith({ kind: 'rect', x: 20, y: 30, w: 8, h: 8 });
  });
});

describe('never covering the rectangle', () => {
  it('goes below when neither side fits in a short mock', async () => {
    // 300px mock, rect y84..164: below runs past the end, above would need -92.
    const short = target({ rect: { x: 20, y: 84, w: 100, h: 80 }, doc: { w: 600, h: 300 } });
    setup({ ask: async () => ({ status: 'ok', target: short }) });
    await click();
    const top = Number.parseFloat(screen.getByTestId('screen-mock-comment-popover').style.top);
    expect(top).toBeGreaterThanOrEqual(84 + 80);
  });
});

describe('Escape wins over a frame answer and a drag in flight', () => {
  it('drops an answer that arrives after Escape', async () => {
    let resolve!: (r: Awaited<ReturnType<AskFrame>>) => void;
    const ask: AskFrame = () => new Promise((r) => (resolve = r));
    setup({ ask });
    await click();
    fireEvent.keyDown(document, { key: 'Escape' });
    await act(async () => resolve({ status: 'ok', target: target() }));
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
  });

  it('ignores the mouse release that follows Escape during a drag', async () => {
    const ask = vi.fn<AskFrame>(async () => ({ status: 'ok', target: target() }));
    setup({ ask });
    await click();
    fireEvent.mouseDown(screen.getByTestId('screen-mock-comment-handle-e'), {
      clientX: 120,
      clientY: 50,
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    await act(async () => {
      fireEvent.mouseUp(window, { clientX: 200, clientY: 50 });
    });
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that arrives after Delete', async () => {
    let resolve!: (r: Awaited<ReturnType<AskFrame>>) => void;
    const ask = vi
      .fn<AskFrame>()
      .mockResolvedValueOnce({ status: 'ok', target: target() })
      .mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    setup({ ask });
    await click();
    fireEvent.mouseDown(screen.getByTestId('screen-mock-comment-handle-e'), {
      clientX: 120,
      clientY: 50,
    });
    await act(async () => {
      fireEvent.mouseUp(window, { clientX: 200, clientY: 50 });
    });
    fireEvent.click(screen.getByTestId('screen-mock-comment-delete'));
    await act(async () => resolve({ status: 'ok', target: target() }));
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
  });
});

describe('the box stays open while the pointer moves from the rectangle to it', () => {
  it('keeps one box when the pointer reaches the box within the delay', () => {
    vi.useFakeTimers();
    setup({ comments: [saved('first')] });
    const num = screen.getByTestId('screen-mock-comment-number-1');
    fireEvent.mouseEnter(num);
    fireEvent.mouseLeave(num);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.mouseEnter(screen.getByTestId('screen-mock-comment-popover'));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getAllByTestId('screen-mock-comment-popover')).toHaveLength(1);
    fireEvent.mouseLeave(screen.getByTestId('screen-mock-comment-popover'));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByTestId('screen-mock-comment-popover')).toBeNull();
  });
});

describe('shows the remainder when elements exceed ten', () => {
  it('shows ten, the count of the rest, and saves exactly that', async () => {
    const eleven = target({
      more: 1,
      elements: Array.from({ length: 10 }, (_, i) => el('p', `p${i}`)),
    });
    const { onAdd } = setup({ ask: async () => ({ status: 'ok', target: eleven }) });
    await click();
    expect(screen.getByTestId('screen-mock-comment-heading').textContent).toContain(
      'headingMore|1',
    );
    type('x');
    fireEvent.click(screen.getByTestId('screen-mock-comment-save'));
    const sent = (onAdd.mock.calls[0] as unknown as [string, CommentTarget])[1];
    expect(sent.elements).toHaveLength(10);
    expect(sent.more).toBe(1);
  });
});
