/**
 * icon-outer-border-spin.test
 *
 * The running-task border must move with a compositor-only property. Animating
 * stroke-dashoffset recalculated style and repainted on every frame.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  BORDER_SPINNER_FRAMES,
  BORDER_SPINNER_PITCH_PX,
} from '@/components/ui/spinner/BorderSpinner';

const css = readFileSync(resolve(__dirname, '../globals.css'), 'utf8');

/** Body of the keyframes block, comments removed. */
function keyframes(): string {
  const body = /@keyframes icon-outer-border-spin\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/.exec(css);
  if (!body) throw new Error('icon-outer-border-spin keyframes not found');
  return body[1].replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('icon-outer-border-spin', () => {
  it('does not animate stroke-dashoffset', () => {
    expect(keyframes()).not.toContain('stroke-dashoffset');
  });

  it('animates transform only', () => {
    const properties = [...keyframes().matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
    expect(properties.length).toBeGreaterThan(0);
    expect(new Set(properties)).toEqual(new Set(['transform']));
  });

  // NOTE: A percentage translate is not guaranteed to run on the compositor.
  it('moves the strip by exactly all frames, in px', () => {
    expect(keyframes()).not.toContain('%)');
    expect(keyframes()).toContain('translateX(0px)');
    expect(keyframes()).toContain(
      `translateX(-${BORDER_SPINNER_FRAMES * BORDER_SPINNER_PITCH_PX}px)`,
    );
  });
});
