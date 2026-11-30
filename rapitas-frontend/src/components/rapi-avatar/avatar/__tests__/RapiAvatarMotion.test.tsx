/**
 * RapiAvatarMotion.test
 *
 * ラピ's idle motion runs as CSS on composited layers. SMIL made Chromium
 * recompute style and layout on every frame, so what is held here is that it
 * stays gone, and that the CSS replacing it moves the same way: same values,
 * same timing, and the same phase on a shared clock.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => `rapiAvatar.${key}`,
}));

import { RapiAvatar, type RapiAvatarState } from '../RapiAvatar';

const STATES: RapiAvatarState[] = ['idle', 'thinking', 'running', 'waiting', 'done', 'error'];

const smil = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('animate, animateTransform, animateMotion, set'));

const css = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('style'))
    .map((s) => s.textContent ?? '')
    .join('\n');

const layer = (el: HTMLElement, motion: 'look' | 'blink' | 'bob' | 'pulse') =>
  el.querySelector<HTMLElement>(`[data-rapi-motion="${motion}"]`)!;

/** The name a layer animates with, or '' when it holds still. */
const nameOf = (el: HTMLElement, motion: 'look' | 'blink' | 'bob' | 'pulse') =>
  layer(el, motion).style.animationName ?? '';

/** `{ stop: declaration }` of one `@keyframes` block. */
function stopsOf(el: HTMLElement, name: string): Record<string, string> {
  const sheet = css(el);
  const start = sheet.indexOf(`@keyframes ${name} {`);
  if (start < 0) throw new Error(`no keyframes named ${name}`);
  const result: Record<string, string> = {};
  let depth = 0;
  let selector = '';
  let body = '';
  for (const ch of sheet.slice(sheet.indexOf('{', start))) {
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) break;
      for (const stop of selector.split(',')) {
        result[stop.trim()] = body.trim().replace(/;$/, '');
      }
      selector = '';
      body = '';
    } else if (depth === 1) {
      selector += ch;
    } else {
      body += ch;
    }
  }
  return result;
}

const expectTiming = (el: HTMLElement, duration: string) => {
  expect(el.style.animationDuration).toBe(duration);
  expect(el.style.animationTimingFunction).toBe('linear');
  expect(el.style.animationIterationCount).toBe('infinite');
};

afterEach(() => vi.restoreAllMocks());

describe('no SMIL is left', () => {
  it.each(STATES.filter((s) => s !== 'running'))('has no SMIL element in %s', (state) => {
    const { container } = render(<RapiAvatar state={state} />);
    expect(smil(container)).toHaveLength(0);
  });

  // The comets travel an ellipse at a constant arc length per second, which no
  // transform reproduces, so they are the one exception.
  it('keeps SMIL only for the comets while running', () => {
    const { container } = render(<RapiAvatar state="running" />);
    const left = smil(container);
    expect(left).toHaveLength(8);
    expect(left.every((a) => a.getAttribute('attributeName') === 'stroke-dashoffset')).toBe(true);
    expect(left.every((a) => a.getAttribute('dur') === '6s')).toBe(true);
  });

  it.each(STATES.filter((s) => s !== 'running'))('has none while startled in %s', (state) => {
    const { container } = render(<RapiAvatar state={state} startled startleKey={1} />);
    expect(smil(container)).toHaveLength(0);
  });
});

describe('the same motion as before', () => {
  it('bobs the "+" along its tilted axis every 3s', () => {
    const { container } = render(<RapiAvatar state="idle" size={120} />);
    expectTiming(layer(container, 'bob'), '3000ms');
    // 0 -2.2 inside rotate(15) scale(0.9), seen from the unrotated layer.
    expect(stopsOf(container, nameOf(container, 'bob'))).toEqual({
      '0%': 'transform: translate(0px, 0px)',
      '50%': 'transform: translate(0.5125px, -1.9125px)',
      '100%': 'transform: translate(0px, 0px)',
    });
  });

  it('bobs higher and faster while waiting', () => {
    const { container } = render(<RapiAvatar state="waiting" size={120} />);
    expectTiming(layer(container, 'bob'), '1200ms');
    expect(stopsOf(container, nameOf(container, 'bob'))['50%']).toBe(
      'transform: translate(0.9317px, -3.4773px)',
    );
  });

  it('looks up and to the right while thinking, over 3s', () => {
    const { container } = render(<RapiAvatar state="thinking" size={120} />);
    expectTiming(layer(container, 'look'), '3000ms');
    expect(stopsOf(container, nameOf(container, 'look'))).toEqual({
      '0%': 'transform: translate(0px, 0px)',
      '33.3333%': 'transform: translate(2.5px, -2.5px)',
      '66.6667%': 'transform: translate(2.5px, -2.5px)',
      '100%': 'transform: translate(0px, 0px)',
    });
  });

  it.each(STATES.filter((s) => s !== 'thinking'))('does not move the eyes in %s', (state) => {
    const { container } = render(<RapiAvatar state={state} />);
    expect(nameOf(container, 'look')).toBe('');
  });

  it.each(['idle', 'thinking', 'running'] as const)('blinks every 4.5s while %s', (state) => {
    const { container } = render(<RapiAvatar state={state} />);
    expectTiming(layer(container, 'blink'), '4500ms');
    // Closed to 0.6 viewBox units from an ry of 5.8, about the eye's centre.
    expect(stopsOf(container, nameOf(container, 'blink'))).toEqual({
      '0%': 'transform: scaleY(1)',
      '92%': 'transform: scaleY(1)',
      '96%': 'transform: scaleY(0.1034)',
      '100%': 'transform: scaleY(1)',
    });
    expect(layer(container, 'blink').style.transformOrigin).toBe('50% 60%');
  });

  it('closes the larger waiting eyes to the same height', () => {
    const { container } = render(<RapiAvatar state="waiting" />);
    expect(stopsOf(container, nameOf(container, 'blink'))['96%']).toBe('transform: scaleY(0.0909)');
  });

  it.each(['done', 'error'] as const)('does not blink while %s', (state) => {
    const { container } = render(<RapiAvatar state={state} />);
    expect(nameOf(container, 'blink')).toBe('');
  });

  it('pulses the "+" from 1 to 0.45 and back every 1.4s while waiting', () => {
    const { container } = render(<RapiAvatar state="waiting" />);
    expectTiming(layer(container, 'pulse'), '1400ms');
    expect(stopsOf(container, nameOf(container, 'pulse'))).toEqual({
      '0%': 'opacity: 1',
      '50%': 'opacity: 0.45',
      '100%': 'opacity: 1',
    });
  });

  it.each(STATES.filter((s) => s !== 'waiting'))('does not pulse in %s', (state) => {
    const { container } = render(<RapiAvatar state={state} />);
    expect(nameOf(container, 'pulse')).toBe('');
  });

  it('holds the "+" still on error', () => {
    const { container } = render(<RapiAvatar state="error" />);
    expect(nameOf(container, 'bob')).toBe('');
  });

  // Pixel translations depend on the size, so two sizes must not share a name.
  it('keeps the keyframes of two sizes apart', () => {
    const small = render(<RapiAvatar state="thinking" size={67.5} />).container;
    const large = render(<RapiAvatar state="thinking" size={240} />).container;
    expect(nameOf(small, 'look')).toBe('rapi-look-67_5');
    expect(nameOf(large, 'look')).toBe('rapi-look-240');
    expect(stopsOf(large, 'rapi-look-240')['33.3333%']).toBe('transform: translate(5px, -5px)');
  });
});

// SMIL ran on the SVG's own timeline, which starts when the SVG is inserted, so
// a state change or a poke did not reset the blink or the bob.
describe('the shared clock', () => {
  const proto = SVGSVGElement.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'getCurrentTime');
  const restore = () => {
    if (original) Object.defineProperty(proto, 'getCurrentTime', original);
    else Reflect.deleteProperty(proto, 'getCurrentTime');
  };
  afterEach(restore);
  // jsdom has no SVG timeline. Only the base (announced) SVG tells the right time.
  const clockAt = (ms: number) => {
    const clock = { ms };
    Object.defineProperty(proto, 'getCurrentTime', {
      configurable: true,
      value(this: Element) {
        const own = Number(this.parentElement?.parentElement?.dataset.clock ?? clock.ms);
        return (this.getAttribute('role') === 'img' ? own : own + 777) / 1000;
      },
    });
    return clock;
  };
  const delay = (el: HTMLElement, motion: Parameters<typeof layer>[1]) =>
    parseFloat(layer(el, motion).style.animationDelay);

  it('starts each loop partway through, by the time already elapsed', () => {
    clockAt(10_000);
    vi.spyOn(performance, 'now').mockReturnValue(123_456);
    const { container } = render(<RapiAvatar state="waiting" />);
    expect(delay(container, 'bob')).toBeCloseTo(-400);
    expect(delay(container, 'blink')).toBeCloseTo(-1000);
    expect(delay(container, 'pulse')).toBeCloseTo(-200);
  });

  it('starts at zero on an exact multiple of the period', () => {
    clockAt(9_000);
    const { container } = render(<RapiAvatar state="idle" />);
    expect(delay(container, 'blink')).toBeCloseTo(0);
    expect(delay(container, 'bob')).toBeCloseTo(0);
  });

  it('follows each avatar its own clock', () => {
    clockAt(0);
    const { getByTestId } = render(
      <>
        <div data-testid="a" data-clock="1000">
          <RapiAvatar state="idle" />
        </div>
        <div data-testid="b" data-clock="2500">
          <RapiAvatar state="idle" />
        </div>
      </>,
    );
    expect(delay(getByTestId('a'), 'bob')).toBeCloseTo(-1000);
    expect(delay(getByTestId('b'), 'bob')).toBeCloseTo(-2500);
  });

  it('leaves the delay alone on a re-render, and re-times a changed period', () => {
    const clock = clockAt(10_000);
    const { container, rerender } = render(<RapiAvatar state="idle" />);
    clock.ms = 11_000;
    rerender(<RapiAvatar state="idle" theme="dark" />);
    expect(delay(container, 'bob')).toBeCloseTo(-1000);
    rerender(<RapiAvatar state="waiting" />);
    expect(delay(container, 'bob')).toBeCloseTo(-200);
  });

  it('times the new eyes after a poke, and again when the startle ends', () => {
    const clock = clockAt(10_000);
    const { container, rerender } = render(<RapiAvatar state="thinking" />);
    const first = layer(container, 'look');

    clock.ms = 11_000;
    rerender(<RapiAvatar state="thinking" startled startleKey={1} />);
    expect(layer(container, 'look')).not.toBe(first);
    expect(delay(container, 'look')).toBeCloseTo(-2000);
    expect(nameOf(container, 'blink')).toBe('');
    expect(layer(container, 'blink').style.animationDelay).toBe('');

    clock.ms = 11_420;
    rerender(<RapiAvatar state="thinking" startleKey={1} />);
    expect(delay(container, 'blink')).toBeCloseTo(-2420);
  });

  it('still draws where there is no SVG timeline', () => {
    Reflect.deleteProperty(proto, 'getCurrentTime');
    const { container } = render(<RapiAvatar state="idle" />);
    expect(delay(container, 'bob')).toBeCloseTo(0);
  });

  // globals.css pauses every animation in a hidden window; SMIL ignored that,
  // and a paused loop would come back out of phase.
  it('keeps the loops running while the window is hidden', () => {
    const { container } = render(<RapiAvatar state="idle" />);
    expect(css(container)).toMatch(
      /\[data-app-hidden='true'\] \[data-rapi-motion\]\s*\{\s*animation-play-state: running !important;/,
    );
  });
});

describe('reduced motion', () => {
  it.each(STATES)('holds everything still in %s', (state) => {
    const { container } = render(<RapiAvatar state={state} reducedMotion />);
    expect(smil(container)).toHaveLength(0);
    for (const el of container.querySelectorAll<HTMLElement>('[data-rapi-motion]')) {
      expect(el.style.animationName).toBe('');
      expect(el.style.animationDelay).toBe('');
    }
    expect(container.querySelectorAll('[data-rapi-motion]')).toHaveLength(4);
  });

  it('still draws the comets, just not moving', () => {
    const { container } = render(<RapiAvatar state="running" reducedMotion />);
    expect(container.querySelectorAll('ellipse[pathLength]')).toHaveLength(8);
  });
});
