// @vitest-environment node
/**
 * ScreenMockResultCheck.browser.test
 *
 * Real-Chromium layout check of the result check, without a mock (#2056) and with one (#2248): the
 * real component with the app's Tailwind and Japanese messages, where the shown side takes the
 * whole width and a tall image scrolls inside its box.
 * With RAPITAS_SCREENSHOT=<file> the rendered screen is also saved there.
 * NOTE: the only skip is on GitHub Actions (no Chromium there); elsewhere it fails when unavailable.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { shouldSkipBrowserTests } from '../../__tests__/browser-test-skip';

const req = createRequire(import.meta.url);
const SRC = path.resolve(__dirname, '../..');
const skipped = shouldSkipBrowserTests(process.env);

// Minimal structural types: playwright-core is loaded dynamically from the backend's install.
interface Page {
  setContent(html: string): Promise<void>;
  addStyleTag(o: { content: string }): Promise<unknown>;
  addScriptTag(o: { content: string }): Promise<unknown>;
  route(url: string, handler: (r: Route) => Promise<void>): Promise<void>;
  waitForSelector(selector: string): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  screenshot(o?: { path?: string; fullPage?: boolean; animations?: 'disabled' }): Promise<Buffer>;
}
interface Route {
  fulfill(o: { contentType: string; body: Buffer }): Promise<void>;
}
interface Browser {
  newPage(o?: { viewport: { width: number; height: number } }): Promise<Page>;
  close(): Promise<void>;
}
interface Esbuild {
  build(o: Record<string, unknown>): Promise<{ outputFiles: { text: string }[] }>;
}

/** Replaces next-intl and the API base so the bundle needs no app runtime. */
function stubs() {
  const messages = JSON.parse(readFileSync(path.join(SRC, '../messages/ja.json'), 'utf-8'));
  const modules: Record<string, string> = {
    'next-intl':
      `const m = ${JSON.stringify(messages.screenMockResult)};` +
      'export const useTranslations = () => (k) => m[k] ?? k;',
    '@/utils/api': "export const API_BASE_URL = 'http://api.test';",
  };
  return {
    name: 'stubs',
    setup(b: {
      onResolve(o: { filter: RegExp }, cb: (a: { path: string }) => object): void;
      onLoad(o: object, cb: (a: { path: string }) => object): void;
    }) {
      b.onResolve({ filter: /^(next-intl|@\/utils\/api)$/ }, (a) => ({
        path: a.path,
        namespace: 'stub',
      }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
        contents: modules[a.path],
        loader: 'js',
      }));
    },
  };
}

async function buildScript(html: string | null): Promise<string> {
  const viteDir = path.dirname(req.resolve('vite/package.json'));
  const esbuild = req(req.resolve('esbuild', { paths: [viteDir] })) as Esbuild;
  const component = path.resolve(__dirname, 'ScreenMockResultCheck').replace(/\\/g, '/');
  const entry = `
    import { createRoot } from 'react-dom/client';
    import { ScreenMockResultCheck } from '${component}';
    const view = { round: 1, questionId: 'screen-result-r1',
      html: ${JSON.stringify(html)},
      imageUrl: '/workflow/tasks/1/screen-result/result?round=1', darkImageUrl: null };
    createRoot(document.getElementById('root')).render(
      <ScreenMockResultCheck view={view} submitting={false} onSubmit={() => {}} />);
  `;
  const result = await esbuild.build({
    stdin: { contents: entry, resolveDir: SRC, loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: { '@': SRC },
    plugins: [stubs()],
  });
  return result.outputFiles[0].text;
}

/** The app's Tailwind utilities used by the components. */
async function buildStyle(): Promise<string> {
  const plugin = req.resolve('@tailwindcss/postcss');
  const postcss = req(req.resolve('postcss', { paths: [path.dirname(plugin)] }));
  const sources = ['ScreenMockResultCheck', 'ScreenMockResultTabs', 'ScreenMockFrame'];
  const css = [
    '@import "tailwindcss" source(none);',
    ...sources.map((name) => `@source "./${name}.tsx";`),
  ].join('\n');
  const result = await postcss([req(plugin)()]).process(css, {
    from: path.join(__dirname, 'screen-result.css'),
  });
  return result.css as string;
}

let browser: Browser | null = null;
let page: Page;
let mockPage: Page;

/** Any PNG stands in for the finished screen. */
async function samplePng(height: number): Promise<Buffer> {
  const sample = await browser!.newPage({ viewport: { width: 640, height } });
  await sample.setContent('<h1 style="font:24px sans-serif">出来上がった画面の見本</h1>');
  return sample.screenshot();
}

/** A page showing the real component, with or without a chosen mock. */
async function openCheck(html: string | null, png: Buffer): Promise<Page> {
  const opened = await browser!.newPage({ viewport: { width: 900, height: 760 } });
  await opened.route('http://api.test/**', (r) =>
    r.fulfill({ contentType: 'image/png', body: png }),
  );
  await opened.setContent(
    '<!doctype html><meta charset="utf-8"><body style="padding:16px"><div id="root"></div></body>',
  );
  await opened.addStyleTag({ content: await buildStyle() });
  await opened.addScriptTag({ content: await buildScript(html) });
  await opened.waitForSelector('[data-testid="screen-mock-result-check"]');
  return opened;
}

beforeAll(async () => {
  if (skipped) return;
  const backend = path.resolve(SRC, '../../rapitas-backend/package.json');
  const pw = createRequire(backend)('playwright-core') as {
    chromium: { launch(o: { headless: boolean }): Promise<Browser> };
  };
  browser = await pw.chromium.launch({ headless: true });
  page = await openCheck(null, await samplePng(240));
  mockPage = await openCheck('<h1>選んだ案の見本</h1>', await samplePng(1600));
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

describe.skipIf(skipped)('result check without a mock in Chromium', () => {
  it('gives the image the whole width and enables ok once it loaded', async () => {
    // The first button is 「このとおりでよい」; it stays disabled until the image has loaded.
    await page.waitForSelector('section + div > button:first-child:not([disabled])');
    const widths = await page.evaluate<{ section: number; article: number; count: number }>(
      `(() => {
        const s = document.querySelector('[data-testid="screen-mock-result-check"] section');
        return { section: s.clientWidth, article: s.querySelector('article').offsetWidth,
          count: s.querySelectorAll('article').length };
      })()`,
    );
    expect(widths.count).toBe(1);
    expect(widths.article).toBe(widths.section);
  });
});

describe.skipIf(skipped)('result check with a mock in Chromium', () => {
  it('shows each side at the whole width with a mock', async () => {
    await mockPage.waitForSelector('section + div > button:first-child:not([disabled])');
    const result = await mockPage.evaluate<{
      section: number;
      article: number;
      image: number;
      box: number;
      scroll: number;
      visible: number;
      frames: number;
      sendRight: number;
      right: number;
    }>(
      `(() => {
        const root = document.querySelector('[data-testid="screen-mock-result-check"]');
        const s = root.querySelector('section');
        const box = s.querySelector('[data-testid="screen-result-image-scroll"]');
        const send = [...root.querySelectorAll(':scope > button')].pop();
        return { section: s.clientWidth, article: s.querySelector('article').offsetWidth,
          image: box.querySelector('img').offsetWidth, box: box.clientWidth,
          scroll: box.scrollHeight, visible: box.clientHeight,
          frames: s.querySelectorAll('iframe').length,
          sendRight: send.getBoundingClientRect().right, right: root.getBoundingClientRect().right };
      })()`,
    );
    expect(result.frames).toBe(0);
    expect(result.article).toBe(result.section);
    expect(result.image).toBe(result.box);
    expect(result.scroll).toBeGreaterThan(result.visible);
    expect(result.sendRight).toBe(result.right);
    const shot = process.env.RAPITAS_SCREENSHOT;
    // Without it the button's opacity transition is caught halfway.
    if (shot) await mockPage.screenshot({ path: shot, fullPage: true, animations: 'disabled' });

    await mockPage.evaluate<void>(`document.querySelectorAll('[role="tab"]')[1].click()`);
    await mockPage.waitForSelector('iframe');
    const mock = await mockPage.evaluate<{ section: number; article: number; image: number }>(
      `(() => {
        const s = document.querySelector('[data-testid="screen-mock-result-check"] section');
        const article = s.querySelector('iframe').closest('article');
        return { section: s.clientWidth, article: article.offsetWidth,
          image: s.querySelector('img').offsetWidth };
      })()`,
    );
    expect(mock.article).toBe(mock.section);
    expect(mock.image).toBe(0);
  });
});
