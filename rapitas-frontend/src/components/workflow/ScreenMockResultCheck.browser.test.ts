// @vitest-environment node
/**
 * ScreenMockResultCheck.browser.test
 *
 * Real-Chromium layout check of the result check without a mock (#2056): the real component with
 * the app's Tailwind and Japanese messages, where the image column takes the whole width.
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

async function buildScript(): Promise<string> {
  const viteDir = path.dirname(req.resolve('vite/package.json'));
  const esbuild = req(req.resolve('esbuild', { paths: [viteDir] })) as Esbuild;
  const component = path.resolve(__dirname, 'ScreenMockResultCheck').replace(/\\/g, '/');
  const entry = `
    import { createRoot } from 'react-dom/client';
    import { ScreenMockResultCheck } from '${component}';
    const view = { round: 1, questionId: 'screen-result-r1', html: null,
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

/** The app's Tailwind utilities used by the component. */
async function buildStyle(): Promise<string> {
  const plugin = req.resolve('@tailwindcss/postcss');
  const postcss = req(req.resolve('postcss', { paths: [path.dirname(plugin)] }));
  const css = '@import "tailwindcss" source(none);\n@source "./ScreenMockResultCheck.tsx";';
  const result = await postcss([req(plugin)()]).process(css, {
    from: path.join(__dirname, 'screen-result.css'),
  });
  return result.css as string;
}

let browser: Browser | null = null;
let page: Page;

beforeAll(async () => {
  if (skipped) return;
  const backend = path.resolve(SRC, '../../rapitas-backend/package.json');
  const pw = createRequire(backend)('playwright-core') as {
    chromium: { launch(o: { headless: boolean }): Promise<Browser> };
  };
  browser = await pw.chromium.launch({ headless: true });
  // Any PNG stands in for the finished screen.
  const sample = await browser.newPage({ viewport: { width: 640, height: 240 } });
  await sample.setContent('<h1 style="font:24px sans-serif">出来上がった画面の見本</h1>');
  const png = await sample.screenshot();
  page = await browser.newPage({ viewport: { width: 900, height: 760 } });
  await page.route('http://api.test/**', (r) => r.fulfill({ contentType: 'image/png', body: png }));
  await page.setContent(
    '<!doctype html><meta charset="utf-8"><body style="padding:16px"><div id="root"></div></body>',
  );
  await page.addStyleTag({ content: await buildStyle() });
  await page.addScriptTag({ content: await buildScript() });
  await page.waitForSelector('[data-testid="screen-mock-result-check"]');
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
    const shot = process.env.RAPITAS_SCREENSHOT;
    // Without it the button's opacity transition is caught halfway.
    if (shot) await page.screenshot({ path: shot, fullPage: true, animations: 'disabled' });
  });
});
