// @vitest-environment node
/**
 * PlanApprovalModal.layout.browser.test
 *
 * On a short or narrow screen every field and button of the approval dialog must stay reachable
 * by scrolling (task 2282). jsdom computes no layout, so the real component is bundled, styled
 * with the product's Tailwind build and measured in Chromium.
 * NOTE: never skips silently; the only skip is on GitHub Actions (no Chromium there).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { shouldSkipBrowserTests } from '../../../__tests__/browser-test-skip';

const req = createRequire(import.meta.url);
const SRC = path.resolve(__dirname, '../../..').replace(/\\/g, '/');
const WORKFLOW = `${SRC}/components/workflow`;

interface Page {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  setContent(html: string): Promise<void>;
  addScriptTag(o: { content: string }): Promise<unknown>;
  click(selector: string): Promise<void>;
  evaluate<T>(fn: string): Promise<T>;
  waitForSelector(selector: string): Promise<unknown>;
  close(): Promise<void>;
}
interface Browser {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Esbuild {
  build(o: Record<string, unknown>): Promise<{ outputFiles: { text: string }[] }>;
}

let browser: Browser | null = null;
let bundle = '';
let css = '';

async function buildBundle(): Promise<string> {
  const viteDir = path.dirname(req.resolve('vite/package.json'));
  const esbuild = req(req.resolve('esbuild', { paths: [viteDir] })) as Esbuild;
  // Real Japanese messages: line wrapping is part of what is being measured.
  const intlStub = `
    import messages from '${SRC}/../messages/ja.json';
    export const useLocale = () => 'ja';
    export const useTranslations = (ns) => (key) =>
      (ns + '.' + key).split('.').reduce((node, part) => node?.[part], messages) ?? key;
  `;
  const entry = `
    import { createRoot } from 'react-dom/client';
    import PlanApprovalModal from '${WORKFLOW}/PlanApprovalModal';
    window.fetch = async () => ({
      ok: true,
      json: async () => ({ success: true, schemaPaths: window.__files }),
    });
    const content = Array.from({ length: 40 }, (_, i) => '計画の本文 ' + i).join('\\n\\n');
    createRoot(document.getElementById('root')).render(
      <PlanApprovalModal isOpen onClose={() => {}} taskId={2282}
        planFile={{ exists: true, content, size: 4096 }} />);
  `;
  const result = await esbuild.build({
    stdin: { contents: entry, resolveDir: SRC, loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    banner: { js: 'var process = { env: { NODE_ENV: "production" } };' },
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: { '@': SRC },
    plugins: [
      {
        name: 'next-intl-stub',
        setup(b: {
          onResolve(o: object, cb: () => object): void;
          onLoad(o: object, cb: () => object): void;
        }) {
          b.onResolve({ filter: /^next-intl$/ }, () => ({ path: 'next-intl', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: intlStub,
            loader: 'js',
            resolveDir: SRC,
          }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

async function buildCss(): Promise<string> {
  const load = async (name: string) =>
    (await import(pathToFileURL(req.resolve(name)).href)).default;
  const postcss = await load('postcss');
  const tailwind = await load('@tailwindcss/postcss');
  const input = [
    "@import 'tailwindcss' source(none);",
    "@plugin '@tailwindcss/typography';",
    `@source '${WORKFLOW}/PlanApprovalModal.tsx';`,
    `@source '${WORKFLOW}/SchemaOverrideFields.tsx';`,
  ].join('\n');
  const output = await postcss([tailwind()]).process(input, { from: `${SRC}/app/layout-test.css` });
  return output.css;
}

beforeAll(async () => {
  if (shouldSkipBrowserTests(process.env)) return;
  const backend = createRequire(path.resolve(SRC, '../../rapitas-backend/package.json'));
  const { chromium } = backend('playwright-core') as {
    chromium: { launch(o: { headless: boolean }): Promise<Browser> };
  };
  browser = await chromium.launch({ headless: true });
  [bundle, css] = await Promise.all([buildBundle(), buildCss()]);
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

/**
 * Scrolls only what a user can scroll (never overflow:hidden), then reports which controls are
 * still not fully on screen.
 */
const UNREACHABLE = (selectors: string[], scroll: boolean) => `(() => {
  const clips = (s) => s.overflowY !== 'visible' || s.overflowX !== 'visible';
  return ${JSON.stringify(selectors)}.filter((selector) => {
    const el = document.querySelector(selector);
    if (!el) return true;
    const ancestors = [];
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) ancestors.push(p);
    for (const p of ${scroll} ? ancestors : []) {
      if (!/(auto|scroll)/.test(getComputedStyle(p).overflowY)) continue;
      const r = el.getBoundingClientRect(), b = p.getBoundingClientRect();
      if (r.bottom > b.bottom) p.scrollTop += r.bottom - b.bottom;
      else if (r.top < b.top) p.scrollTop -= b.top - r.top;
    }
    const r = el.getBoundingClientRect();
    let top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
    for (const p of ancestors.filter((a) => clips(getComputedStyle(a)))) {
      const b = p.getBoundingClientRect();
      top = Math.max(top, b.top);
      bottom = Math.min(bottom, b.bottom);
    }
    return bottom - top < r.height - 1;
  });
})()`;

const REASON = '#schema-override-reason';
const FOOTER = ['[data-testid="plan-cancel"]', '[data-testid="plan-reject"]'];
const APPROVE = '[data-testid="plan-approve"]';

async function open(width: number, height: number, fileCount: number): Promise<Page> {
  const page = await browser!.newPage();
  await page.setViewportSize({ width, height });
  await page.setContent(`<style>${css}</style><div id="root"></div>`);
  const files = Array.from(
    { length: fileCount },
    (_, i) => `rapitas-backend/prisma/schema/model-${i}.prisma`,
  );
  await page.evaluate(`window.__files = ${JSON.stringify(files)}`);
  await page.addScriptTag({ content: bundle });
  await page.waitForSelector(REASON);
  return page;
}

describe.skipIf(shouldSkipBrowserTests(process.env))('PlanApprovalModal on small screens', () => {
  it.each([
    { name: '320px-high landscape screen', width: 568, height: 320, files: 2 },
    { name: '200% browser zoom', width: 640, height: 360, files: 2 },
    { name: '300% browser zoom', width: 427, height: 240, files: 2 },
    { name: 'file list at its maximum height', width: 1280, height: 400, files: 30 },
    { name: 'narrow screen with wrapping text', width: 320, height: 480, files: 2 },
  ])(
    'keeps the reason and every button reachable: $name',
    async ({ width, height, files }) => {
      const page = await open(width, height, files);
      for (const control of [REASON, APPROVE, ...FOOTER]) {
        expect(await page.evaluate(UNREACHABLE([control], true))).toEqual([]);
      }
      await page.close();
    },
    30_000,
  );

  it.each([
    { width: 568, height: 320 },
    { width: 1280, height: 500 },
  ])(
    'keeps both reasons and the buttons reachable while rejecting at $width x $height',
    async ({ width, height }) => {
      const page = await open(width, height, 2);
      await page.click('[data-testid="plan-reject"]');
      for (const control of [REASON, '#reject-reason', ...FOOTER]) {
        expect(await page.evaluate(UNREACHABLE([control], true))).toEqual([]);
      }
      await page.close();
    },
    30_000,
  );

  it('shows the reason and the buttons without scrolling on a desktop screen', async () => {
    const page = await open(1280, 900, 2);
    expect(await page.evaluate(UNREACHABLE([REASON, APPROVE, ...FOOTER], false))).toEqual([]);
    await page.close();
  }, 30_000);
});
