/**
 * globals-split.test
 *
 * globals.css keeps the theme block and imports its body from src/styles/globals/.
 * The parts are contiguous slices of the original file, so the cascade (including
 * the later duplicate @keyframes that win) must be unchanged.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { compile } from 'tailwindcss';

const appDir = resolve(__dirname, '..');
const globalsPath = resolve(appDir, 'globals.css');
const PARTS = [
  '01-base-execution.css',
  '02-animations-notes.css',
  '03-components.css',
  '04-desktop-frame.css',
];
const partPath = (name: string) => resolve(appDir, '../styles/globals', name);

describe('globals.css split', () => {
  it('imports every part, in order, after the theme block', () => {
    const css = readFileSync(globalsPath, 'utf8');
    const imports = [...css.matchAll(/@import\s+["']\.\.\/styles\/globals\/([^"']+)["']/g)].map(
      (m) => m[1],
    );
    expect(imports).toEqual(PARTS);
    expect(css.indexOf('@theme {')).toBeLessThan(css.indexOf(`globals/${PARTS[0]}`));
  });

  it('keeps every css file at or below 500 lines', () => {
    for (const file of [globalsPath, ...PARTS.map(partPath)]) {
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file, 'utf8').split('\n').length - 1, file).toBeLessThanOrEqual(500);
    }
  });

  it('import 展開後も元の分割境界の空行を保持する', () => {
    // import 行の改行も置換し、入口に残した境界空行をその位置で保持する。
    const expanded = readFileSync(globalsPath, 'utf8').replace(
      /^@import ['"]\.\.\/styles\/globals\/([^'"]+)['"];\n/gm,
      (_line, name: string) => readFileSync(partPath(name), 'utf8'),
    );
    const boundaries = [
      'rgba(255, 255, 255, 0.1);\n}\n\n/* Download completion animation */',
      'color: #8b5cf6;\n}\n\n.code-block-container .token.atrule,',
      "this removal — see ui-design-language.md §5, 2026-07-25. */\n\n/* ラピ's split pane",
    ];
    for (const boundary of boundaries) {
      expect(expanded.includes(boundary), boundary).toBe(true);
    }
  });

  it('compiles with the later duplicate keyframes still last', async () => {
    const compiler = await compile(readFileSync(globalsPath, 'utf8'), {
      base: appDir,
      // The typography plugin is irrelevant to ordering; a no-op keeps the compile hermetic.
      loadModule: async () => ({ path: '', module: () => {}, base: appDir }),
      // Resolve @import the way the Tailwind PostCSS plugin does: relative to the importing file.
      loadStylesheet: async (id, base) => {
        const path = id.startsWith('.')
          ? resolve(base, id)
          : resolve(__dirname, '../../../node_modules', id, 'index.css');
        return { path, base: resolve(path, '..'), content: readFileSync(path, 'utf8') };
      },
    });
    const out = { css: compiler.build([]) };
    const names = [...out.css.matchAll(/@keyframes successPop/g)];
    expect(names.length).toBeGreaterThanOrEqual(2);
    const spin = out.css.indexOf('@keyframes icon-outer-border-spin');
    const lastPop = out.css.lastIndexOf('@keyframes successPop');
    expect(spin).toBeGreaterThan(-1);
    expect(spin).toBeLessThan(lastPop);
    // The later definition (scale 1.2) must be the one emitted last, since it wins.
    expect(out.css.slice(lastPop, lastPop + 200)).toContain('scale(1.2)');
  }, 60000);
});
