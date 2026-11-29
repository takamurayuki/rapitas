/**
 * useFloatHitRects.observe.test
 *
 * Task 1579: her rectangles are re-measured when something changes, never on
 * a clock.
 */
import { act, renderHook } from '@testing-library/react';
import { useFloatHitRects } from '../useFloatHitRects';

vi.mock('../tauri-bus', () => ({ invokeQuietly: vi.fn() }));

type Box = { x: number; y: number; w: number; h: number };

const measured = vi.fn();

function box(el: Element, r: Box) {
  el.getBoundingClientRect = () => {
    measured();
    return { left: r.x, top: r.y, width: r.w, height: r.h } as DOMRect;
  };
}

function mount(r: Box, attribute = 'data-rapi-avatar') {
  const el = document.createElement('div');
  el.setAttribute(attribute, 'true');
  box(el, r);
  document.body.appendChild(el);
  return el;
}

/** Let the MutationObserver deliver, then run the deferred measurement. */
const settle = (ms = 100) =>
  act(async () => {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(ms);
  });

const rect = (x: number, y: number) => ({ x: x - 4, y: y - 4, width: 76, height: 76 });

describe('useFloatHitRects — measured on change', () => {
  const send = vi.fn();
  let avatar: HTMLElement;
  let at: Box;

  beforeEach(() => {
    vi.useFakeTimers();
    send.mockReset();
    at = { x: 100, y: 200, w: 68, h: 68 };
    avatar = mount(at);
    measured.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('does not measure while nothing changes (60 s)', async () => {
    renderHook(() => useFloatHitRects(true, send));
    await settle();
    measured.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    console.info(`[task-1579] hit-rect measurements per idle 60 s: ${measured.mock.calls.length}`);
    expect(measured).not.toHaveBeenCalled();
  });

  it('re-measures when she is moved by inline style', async () => {
    renderHook(() => useFloatHitRects(true, send));
    await settle();
    at.x = 300;
    avatar.style.right = '10px';
    await settle();
    expect(send).toHaveBeenLastCalledWith([rect(300, 200)]);
  });

  it('re-measures when a bubble appears and disappears', async () => {
    renderHook(() => useFloatHitRects(true, send));
    await settle();
    const bubble = mount({ x: 10, y: 20, w: 68, h: 68 }, 'data-speech-bubble');
    await settle();
    expect(send).toHaveBeenLastCalledWith([rect(100, 200), rect(10, 20)]);
    bubble.remove();
    await settle();
    expect(send).toHaveBeenLastCalledWith([rect(100, 200)]);
  });

  it.each([
    ['animationend', () => avatar.dispatchEvent(new Event('animationend', { bubbles: true }))],
    ['transitionend', () => avatar.dispatchEvent(new Event('transitionend', { bubbles: true }))],
    ['window resize', () => window.dispatchEvent(new Event('resize'))],
    ['scroll', () => avatar.dispatchEvent(new Event('scroll'))],
  ])('re-measures on %s', async (_label, trigger) => {
    renderHook(() => useFloatHitRects(true, send));
    await settle();
    at.y = 400;
    trigger();
    await settle();
    expect(send).toHaveBeenLastCalledWith([rect(100, 400)]);
  });

  it('re-measures when an observed box changes size', async () => {
    let notify!: () => void;
    const observed: Element[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          notify = callback;
        }
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    renderHook(() => useFloatHitRects(true, send));
    await settle();
    expect(observed).toEqual([avatar]);
    at.w = 100;
    notify();
    await settle();
    expect(send).toHaveBeenLastCalledWith([{ x: 96, y: 196, width: 108, height: 76 }]);
  });

  it('folds a burst of changes within 100 ms into one measurement', async () => {
    // Burst right after the initial measurement, inside its 100 ms floor.
    renderHook(() => useFloatHitRects(true, send));
    measured.mockClear();
    for (let i = 0; i < 5; i += 1) {
      avatar.style.right = `${i}px`;
      await settle(5);
    }
    await settle();
    expect(measured).toHaveBeenCalledTimes(1);
  });

  it('detaches everything on unmount, including a pending measurement', async () => {
    const view = renderHook(() => useFloatHitRects(true, send));
    await settle(0);
    avatar.style.right = '1px';
    await act(async () => {
      await Promise.resolve();
    });
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    send.mockClear();
    at.x = 500;
    avatar.style.right = '2px';
    window.dispatchEvent(new Event('resize'));
    await settle();
    expect(send).not.toHaveBeenCalled();
  });

  it('watches nothing while she is hidden', async () => {
    renderHook(() => useFloatHitRects(false, send));
    avatar.style.right = '2px';
    window.dispatchEvent(new Event('resize'));
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith([]);
    expect(measured).not.toHaveBeenCalled();
  });
});
