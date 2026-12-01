/**
 * BorderSpinner.test
 *
 * Each frame must reproduce the dash position the former linear
 * stroke-dashoffset animation had at the same instant.
 */
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import BorderSpinner, {
  BORDER_SPINNER_FRAMES,
  BORDER_SPINNER_PITCH_PX,
  type BorderSpinnerShape,
} from './BorderSpinner';

function draw(shape: BorderSpinnerShape, color = '#3b82f6') {
  const { container, rerender } = render(<BorderSpinner shape={shape} color={color} />);
  const host = container.querySelector('[data-border-spinner]') as HTMLElement;
  return { host, rerender, rects: () => [...host.querySelectorAll('rect')] };
}

const SHAPES = [
  { shape: 32, side: '30', rx: '7', dash: 20, gap: 87.96 },
  { shape: 24, side: '22', rx: '5', dash: 14, gap: 65.42 },
  { shape: 20, side: '18', rx: '4', dash: 12, gap: 53.13 },
] as const;

describe('BorderSpinner', () => {
  it.each(SHAPES)('draws every frame of shape $shape', ({ shape, side, rx, dash, gap }) => {
    const rects = draw(shape).rects();
    expect(rects).toHaveLength(BORDER_SPINNER_FRAMES);
    const first = rects[0];
    expect(first.getAttribute('width')).toBe(side);
    expect(first.getAttribute('height')).toBe(side);
    expect(first.getAttribute('rx')).toBe(rx);
    expect(first.getAttribute('stroke-dasharray')).toBe(`${dash} ${gap}`);
    expect(first.getAttribute('stroke-linecap')).toBe('round');
    // One loop is exactly one dash period, so the last frame joins the first.
    expect(Number(first.getAttribute('stroke-dashoffset'))).toBeCloseTo(0, 6);
    const last = Number(rects[BORDER_SPINNER_FRAMES - 1].getAttribute('stroke-dashoffset'));
    expect(last).toBeCloseTo(
      -((dash + gap) * (BORDER_SPINNER_FRAMES - 1)) / BORDER_SPINNER_FRAMES,
      6,
    );
  });

  it('places the frames one pitch apart inside a clipped window', () => {
    const { host } = draw(32);
    const frames = [...host.querySelectorAll('svg')];
    expect(host.className).toContain('overflow-hidden');
    expect(frames[1].style.left).toBe(`${BORDER_SPINNER_PITCH_PX}px`);
    expect(frames[89].style.left).toBe(`${89 * BORDER_SPINNER_PITCH_PX}px`);
    expect(frames[0].getAttribute('viewBox')).toBe('0 0 32 32');
  });

  it('steps the strip once per frame over 1.5 s', () => {
    const strip = draw(32).host.firstElementChild as HTMLElement;
    expect(strip.style.animation).toBe(
      `icon-outer-border-spin 1.5s steps(${BORDER_SPINNER_FRAMES}) infinite`,
    );
  });

  it('is hidden from assistive technology', () => {
    expect(draw(32).host.getAttribute('aria-hidden')).toBe('true');
  });

  it('changes colour without replacing the animated strip', () => {
    const { host, rerender, rects } = draw(32);
    const strip = host.firstElementChild;
    rerender(<BorderSpinner shape={32} color="#f59e0b" />);
    expect(rects().every((r) => r.getAttribute('stroke') === '#f59e0b')).toBe(true);
    expect(host.firstElementChild).toBe(strip);
  });
});
