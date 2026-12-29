/**
 * ScreenMockResultDiff.contrast.test
 *
 * Every diff line colour of the result check (#2311) keeps WCAG AA contrast (4.5:1) on its
 * background, in light and dark, computed from the palette the app ships.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { LINE_CLASS } from './ScreenMockResultDiff';

const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf-8');
// The app's own palette wins over Tailwind's.
const css = read('node_modules/tailwindcss/theme.css') + read('src/app/globals.css');

/** WCAG relative luminance of a palette colour written in oklch. */
function luminance(name: string): number {
  const pattern = String.raw`--color-${name}:\s*oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)`;
  const found = [...css.matchAll(new RegExp(pattern, 'g'))].pop();
  if (!found) throw new Error(`no oklch colour: ${name}`);
  const [L, C, H] = [Number(found[1]) / 100, Number(found[2]), Number(found[3])];
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const [r, g, bl] = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => Math.min(1, Math.max(0, v)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

function contrast(text: string, background: string): number {
  const [hi, lo] = [luminance(text), luminance(background)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The colour of a class list; a line without its own background sits on the diff box. */
function colour(classes: string, prefix: string, fallback: string): string {
  const hit = classes.split(' ').find((c) => c.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

describe('diff line contrast', () => {
  it.each(Object.entries(LINE_CLASS))('%s lines are readable in both themes', (_kind, classes) => {
    const light = contrast(colour(classes, 'text-', ''), colour(classes, 'bg-', 'zinc-50'));
    const dark = contrast(
      colour(classes, 'dark:text-', ''),
      colour(classes, 'dark:bg-', 'zinc-900'),
    );
    expect(light).toBeGreaterThanOrEqual(4.5);
    expect(dark).toBeGreaterThanOrEqual(4.5);
  });
});
