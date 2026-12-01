/**
 * RapiAvatarComet.test
 *
 * The comets run as a pre-drawn strip stepped by `transform`, replacing SMIL
 * that made Chromium recompute style on every frame. Held here: no SMIL is
 * left, and the frames, period, direction and phase match what SMIL drew.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => `rapiAvatar.${key}`,
}));

import { RapiAvatar, type RapiAvatarState } from '../RapiAvatar';
import { stripFrames, stripSvg, strips } from './comet-strip-reader';

const STATES: RapiAvatarState[] = ['idle', 'thinking', 'running', 'waiting', 'done', 'error'];
const SMIL = 'animate, animateTransform, animateMotion, set';

const smilCount = (el: HTMLElement) =>
  el.querySelectorAll(SMIL).length +
  strips(el).reduce((n, s) => n + stripSvg(s).querySelectorAll(SMIL).length, 0);

const css = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('style'))
    .map((s) => s.textContent ?? '')
    .join('\n');

const num = (el: Element, name: string) => Number(el.getAttribute(name));

describe('no SMIL is left', () => {
  const variants = [{}, { startled: true, startleKey: 1 }, { reducedMotion: true }];

  it.each(STATES)('has no SMIL element in %s, moving, startled or still', (state) => {
    for (const props of variants) {
      const { container, unmount } = render(<RapiAvatar state={state} {...props} />);
      expect(smilCount(container)).toBe(0);
      unmount();
    }
  });

  it('has none with four comets either', () => {
    const { container } = render(<RapiAvatar state="running" agents={4} />);
    expect(strips(container)).toHaveLength(2);
    expect(smilCount(container)).toBe(0);
  });

  it.each(STATES.filter((s) => s !== 'running'))('draws no comet in %s', (state) => {
    const { container } = render(<RapiAvatar state={state} />);
    expect(strips(container)).toHaveLength(0);
  });
});

describe('the same period and direction as SMIL', () => {
  it.each([1, 2, 3, 4])('laps in 6s with %i comet(s), one image step at a time', (agents) => {
    const { container } = render(<RapiAvatar state="running" size={68} agents={agents} />);
    const frames = 180 / agents;
    expect(strips(container)).toHaveLength(2);
    for (const strip of strips(container)) {
      expect(parseFloat(strip.style.animationDuration) * agents).toBeCloseTo(6000);
      expect(strip.style.animationTimingFunction).toBe(`steps(${frames})`);
      expect(strip.style.animationIterationCount).toBe('infinite');
      expect(stripFrames(strip)).toHaveLength(frames);
      // The strip slides left by one whole strip, so step k shows frame k.
      const name = strip.style.animationName;
      expect(css(container)).toContain(
        `@keyframes ${name} {\n  from { transform: translate(0px, 0px); }\n  to { transform: translate(-${frames * 64}px, 0px); }\n}`,
      );
    }
  });

  // SMIL ran dashoffset from `len` down to `len - 100` over one lap.
  it('moves every layer forward by 100/180 of the orbit per frame', () => {
    const { container } = render(<RapiAvatar state="running" size={68} />);
    const frames = stripFrames(strips(container)[0]);
    const lengths = [34, 20, 10, 0.01];
    frames.forEach((frame, k) => {
      expect(num(frame, 'x')).toBe(k * 64);
      Array.from(frame.querySelectorAll('ellipse')).forEach((e, i) => {
        expect(num(e, 'stroke-dashoffset')).toBeCloseTo(lengths[i] - (100 * k) / 180, 3);
      });
    });
  });
});

describe('the same shape as before', () => {
  it('draws four layers on the tilted ellipse', () => {
    const { container } = render(<RapiAvatar state="running" size={68} />);
    const strip = strips(container)[0];
    const group = stripSvg(strip).querySelector('g[stroke-linecap]')!;
    expect(group.getAttribute('stroke')).toBe('#F59E0B');
    expect(group.getAttribute('stroke-linecap')).toBe('round');
    expect(group.getAttribute('fill')).toBe('none');
    const layers = Array.from(stripFrames(strip)[0].querySelectorAll('ellipse'));
    expect(
      layers.map((e) => [
        e.getAttribute('stroke-dasharray'),
        num(e, 'stroke-width'),
        num(e, 'opacity'),
      ]),
    ).toEqual([
      ['34 66', 1.4, 0.18],
      ['20 80', 2.4, 0.32],
      ['10 90', 3.6, 0.6],
      ['0.01 99.99', 6.4, 1],
    ]);
    for (const e of layers) {
      expect([num(e, 'cx'), num(e, 'cy'), num(e, 'rx'), num(e, 'ry')]).toEqual([60, 70, 54, 17]);
      expect(num(e, 'pathLength')).toBe(100);
      expect(e.parentElement?.getAttribute('transform')).toBe('rotate(-18 60 70)');
    }
  });

  it('spaces several comets evenly and never more than four', () => {
    const { container } = render(<RapiAvatar state="running" agents={99} />);
    const head = stripFrames(strips(container)[0])[0].querySelectorAll('ellipse')[3];
    expect(head.getAttribute('stroke-dasharray')).toBe('0.01 24.99');
  });

  it('puts the window on even CSS pixels, scaled like the drawing', () => {
    const { container } = render(<RapiAvatar state="running" size={68} />);
    const strip = strips(container)[0];
    const win = strip.parentElement!;
    expect([win.style.marginLeft, win.style.marginTop, win.style.width, win.style.height]).toEqual([
      '2px',
      '22px',
      '64px',
      '34px',
    ]);
    expect(win.style.overflow).toBe('hidden');
    expect(strip.style.width).toBe('11520px');
    expect(strip.style.backgroundSize).toBe('11520px 34px');
    expect(strip.style.backgroundRepeat).toBe('no-repeat');
    const k = 68 / 120;
    const viewBox = stripFrames(strip)[0].getAttribute('viewBox')!.split(' ').map(Number);
    [2, 22, 64, 34].forEach((px, i) => expect(viewBox[i]).toBeCloseTo(px / k, 3));
  });

  it('follows other sizes with the same rule', () => {
    const { container } = render(<RapiAvatar state="running" size={240} />);
    const win = strips(container)[0].parentElement!;
    expect([win.style.marginLeft, win.style.marginTop, win.style.width, win.style.height]).toEqual([
      '8px',
      '84px',
      '224px',
      '112px',
    ]);
  });
});

describe('stacking and stillness', () => {
  it('clips only the front pass to the near half', () => {
    const { container } = render(<RapiAvatar state="running" size={68} />);
    const [back, front] = strips(container).map((s) => s.parentElement!);
    expect(back.style.clipPath).toBe('');
    expect(front.style.clipPath).toMatch(/^polygon\(/);
    // Back pass behind the body, front pass after it.
    const body = container.querySelector('circle')!;
    expect(back.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(body.compareDocumentPosition(front) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('holds one still frame under reduced motion', () => {
    const { container } = render(<RapiAvatar state="running" size={68} reducedMotion />);
    expect(strips(container)).toHaveLength(2);
    for (const strip of strips(container)) {
      expect(strip.style.animationName).toBe('');
      expect(strip.style.animationTimingFunction).toBe('');
      expect(strip.style.animationDelay).toBe('');
      expect(stripFrames(strip)).toHaveLength(1);
      const first = stripFrames(strip)[0].querySelector('ellipse')!;
      expect(num(first, 'stroke-dashoffset')).toBeCloseTo(34);
    }
  });
});

describe('the shared clock', () => {
  const proto = SVGSVGElement.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'getCurrentTime');
  afterEach(() => {
    if (original) Object.defineProperty(proto, 'getCurrentTime', original);
    else Reflect.deleteProperty(proto, 'getCurrentTime');
  });
  const clockAt = (ms: number) => {
    const clock = { ms };
    Object.defineProperty(proto, 'getCurrentTime', {
      configurable: true,
      value: () => clock.ms / 1000,
    });
    return clock;
  };

  it('starts where SMIL would be on the base SVG clock', () => {
    clockAt(10_000);
    const { container } = render(<RapiAvatar state="running" />);
    expect(strips(container)).toHaveLength(2);
    for (const strip of strips(container)) {
      expect(parseFloat(strip.style.animationDelay)).toBeCloseTo(-4000);
    }
  });

  it('re-times from the clock when the comet count changes', () => {
    const clock = clockAt(10_000);
    const { container, rerender } = render(<RapiAvatar state="running" />);
    const before = strips(container)[0].style.animationName;
    clock.ms = 11_000;
    rerender(<RapiAvatar state="running" agents={4} />);
    const strip = strips(container)[0];
    expect(strip.style.animationName).not.toBe(before);
    expect(strip.style.animationTimingFunction).toBe('steps(45)');
    expect(parseFloat(strip.style.animationDelay)).toBeCloseTo(-500);
  });
});
