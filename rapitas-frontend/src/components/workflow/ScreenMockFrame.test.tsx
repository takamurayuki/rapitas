/**
 * ScreenMockFrame.test
 *
 * Pins how the large mock frame takes its height: from the frame's own report, from nobody
 * else, a bounded number of times, and by the old page-by-page growth when no report comes.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScreenMockFrame, VIEWER_SANDBOX } from './ScreenMockFrame';
import { MOCK_FRAME_SCRIPT } from './screen-mock-frame-doc';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));

const frame = () => screen.getByTestId('screen-mock-viewer-frame') as HTMLIFrameElement;
const box = () => screen.getByTestId('screen-mock-viewer-scroll');

function report(height: unknown, source: MessageEventSource | null = frame().contentWindow) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'rapitas-mock-height', height }, source }),
    );
  });
}

function reachBottom() {
  Object.defineProperty(box(), 'clientHeight', { value: 510, configurable: true });
  Object.defineProperty(box(), 'scrollHeight', { value: 1200, configurable: true });
  box().scrollTop = 690;
  fireEvent.scroll(box());
}

describe('ScreenMockFrame', () => {
  it('runs scripts in the frame but never shares the page origin', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    expect(VIEWER_SANDBOX).toBe('allow-scripts');
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame().hasAttribute('inert')).toBe(true);
  });

  it('gives the frame the mock wrapped in the policy and the reporter', () => {
    render(<ScreenMockFrame title="t" html="<p>案</p>" />);
    const doc = frame().getAttribute('srcdoc') ?? '';
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain('<p>案</p>');
    expect(doc).toContain(MOCK_FRAME_SCRIPT);
  });

  it('takes the height its own frame reports', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    expect(frame().style.height).toBe('1200px');
    report(432);
    expect(frame().style.height).toBe('432px');
  });

  it('ignores a height reported by anything but its own frame', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    report(432, window);
    report(432, null);
    expect(frame().style.height).toBe('1200px');
  });

  it('ignores a message that is not a height', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    report('432');
    report(-1);
    expect(frame().style.height).toBe('1200px');
  });

  it('stops growing at the bottom once the height is known', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    report(900);
    reachBottom();
    reachBottom();
    expect(frame().style.height).toBe('900px');
  });

  it('still grows page by page when no height was ever reported', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    reachBottom();
    expect(frame().style.height).toBe('2400px');
  });

  it('accepts a bounded number of reports, so a mock sized to the viewport cannot grow forever', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    for (let i = 1; i <= 12; i++) report(1000 + i * 60);
    expect(frame().style.height).toBe('1300px');
  });
});

describe('asking the frame which element a click means', () => {
  const answerFor = (id: unknown, over: Record<string, unknown> = {}) => ({
    type: 'rapitas-mock-answer',
    id,
    rect: { x: 10, y: 20, w: 100, h: 30 },
    doc: { w: 600, h: 400 },
    partial: false,
    more: 0,
    elements: [{ path: [0], tag: 'div', text: 'hi', outer: '<div>hi</div>' }],
    ...over,
  });
  const api = {
    comments: [],
    atCap: false,
    onAdd: () => true,
    onUpdate: () => true,
    onRemove: () => {},
  };
  const layer = () => screen.getByTestId('screen-mock-comment-layer');
  const send = (data: unknown, source: MessageEventSource | null = frame().contentWindow) =>
    act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data, source }));
    });
  const click = (x = 15, y = 25) =>
    act(async () => {
      fireEvent.click(layer(), { clientX: x, clientY: y });
    });
  const setup = (ready = true) => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" commenting={api} />);
    const post = vi.spyOn(frame().contentWindow as Window, 'postMessage');
    if (ready) report(300);
    return post;
  };
  const lastId = (post: ReturnType<typeof setup>) =>
    (post.mock.calls[post.mock.calls.length - 1][0] as { id: number }).id;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the frame inert with the sandbox unchanged while commenting', () => {
    setup();
    expect(frame().hasAttribute('inert')).toBe(true);
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('ignores clicks before the height arrives', async () => {
    const post = setup(false);
    await click();
    expect(post).not.toHaveBeenCalled();
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
  });

  it('sends a point query and believes the matching answer from its own frame', async () => {
    const post = setup();
    await click(15, 25);
    expect(post).toHaveBeenCalledWith(
      { type: 'rapitas-mock-query', id: lastId(post), kind: 'point', x: 15, y: 25 },
      '*',
    );
    await send(answerFor(lastId(post)));
    expect(screen.getByTestId('screen-mock-comment-draft')).toBeTruthy();
  });

  it('ignores replies from other windows or ids', async () => {
    vi.useFakeTimers();
    const post = setup();
    await click();
    await send(answerFor(lastId(post)), window);
    await send(answerFor(lastId(post) + 1));
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByTestId('screen-mock-comment-unreadable')).toBeTruthy();
  });

  it('shows the unreadable notice for invalid answers', async () => {
    vi.useFakeTimers();
    const post = setup();
    await click();
    await send(answerFor(lastId(post), { elements: [] }));
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByTestId('screen-mock-comment-unreadable').textContent).toBe('unreadable');
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
  });

  it('times out after 500ms and drops a late answer', async () => {
    vi.useFakeTimers();
    const post = setup();
    await click();
    const id = lastId(post);
    await act(async () => {
      vi.advanceTimersByTime(499);
    });
    expect(screen.queryByTestId('screen-mock-comment-unreadable')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId('screen-mock-comment-unreadable')).toBeTruthy();
    await send(answerFor(id));
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
  });

  it('drops the answer of a click that a newer click replaced', async () => {
    const post = setup();
    await click(1, 1);
    const first = lastId(post);
    await click(2, 2);
    const second = lastId(post);
    expect(second).not.toBe(first);
    await send(answerFor(first));
    expect(screen.queryByTestId('screen-mock-comment-draft')).toBeNull();
    await send(answerFor(second));
    expect(screen.getByTestId('screen-mock-comment-draft')).toBeTruthy();
  });
});
