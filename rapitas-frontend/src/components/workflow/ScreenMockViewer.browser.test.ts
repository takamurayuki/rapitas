// @vitest-environment node
/**
 * ScreenMockViewer.browser.test
 *
 * Real-Chromium regression tests for the screen-mock viewer: the real component is bundled with
 * esbuild and driven with real clicks and real Tab / arrow key presses, which jsdom cannot do.
 * NOTE: never skips silently. If Chromium, playwright-core or the bundler cannot be prepared the
 * suite FAILS with the reason; the only opt-outs are RAPITAS_SKIP_BROWSER_TESTS=1 and GitHub Actions (no Chromium there), which show the
 * tests as skipped (not passed).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const req = createRequire(import.meta.url);
const SRC = path.resolve(__dirname, '../..');
const WORKFLOW = path.resolve(__dirname);

// Minimal structural types: playwright-core is loaded dynamically from the backend's install.
interface Page {
  setContent(html: string): Promise<void>;
  addScriptTag(o: { content: string }): Promise<unknown>;
  click(selector: string, o?: { position?: { x: number; y: number } }): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  evaluate<T>(fn: string | (() => T)): Promise<T>;
  waitForSelector(selector: string, o?: { state?: string }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  locator(selector: string): { count(): Promise<number> };
  frames(): Frame[];
}
interface Frame {
  frameElement(): Promise<{ getAttribute(n: string): Promise<string | null> }>;
  locator(selector: string): { boundingBox(): Promise<{ y: number; height: number } | null> };
}
interface Browser {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

// Minimal esbuild surface: the package is resolved at runtime through vite, not declared here.
interface EsbuildPlugin {
  name: string;
  setup(b: {
    onResolve(o: { filter: RegExp }, cb: () => { path: string; namespace: string }): void;
    onLoad(
      o: { filter: RegExp; namespace: string },
      cb: () => { contents: string; loader: string },
    ): void;
  }): void;
}
interface Esbuild {
  build(o: Record<string, unknown> & { plugins: EsbuildPlugin[] }): Promise<{
    outputFiles: { text: string }[];
  }>;
}

let browser: Browser | null = null;
let bundle = '';

const TID = (id: string) => `[data-testid="${id}"]`;
const ACTIVE = `document.activeElement ? (document.activeElement.getAttribute('data-testid') || document.activeElement.tagName) : null`;

async function buildBundle(): Promise<string> {
  const viteDir = path.dirname(req.resolve('vite/package.json'));
  const esbuild = req(req.resolve('esbuild', { paths: [viteDir] })) as Esbuild;
  const entry = `
    import { createRoot } from 'react-dom/client';
    import { ScreenMockChooser } from '${WORKFLOW.replace(/\\/g, '/')}/ScreenMockChooser';
    const mocks = [1, 2, 3].map((n) => ({ id: 'mock-' + n, summary: '狙い' + n,
      html: '<!doctype html><body style="margin:0"><input id="x"><a href="#">link</a><p>案 ' + n + '</p>'
        + '<div style="height:' + [0, 1150, 3000][n - 1] + 'px"></div><button id="end" style="height:40px">end</button>'
        + '<script>document.body.insertAdjacentHTML("beforeend", "<div style=height:5000px></div>")</' + 'script>'
        + '</body>' }));
    window.__sent = [];
    createRoot(document.getElementById('root')).render(
      <ScreenMockChooser questionId="screen-mock-r1" mocks={mocks} submitting={false}
        onSubmit={(a, s) => window.__sent.push([a, s])} />);
  `;
  const result = await esbuild.build({
    stdin: { contents: entry, resolveDir: SRC, loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: { '@': SRC },
    plugins: [
      {
        name: 'next-intl-stub',
        setup(b) {
          b.onResolve({ filter: /^next-intl$/ }, () => ({ path: 'next-intl', namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents:
              'export const useTranslations = () => (k, v) => v ? k + "|" + Object.values(v).join("|") : k;',
            loader: 'js',
          }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

/** Steps needed before any real-browser test can run; each may throw. */
interface BrowserSteps {
  loadPlaywright: () => { chromium: { launch(o: { headless: boolean }): Promise<unknown> } };
  build: () => Promise<string>;
}

/**
 * Prepares the browser and the bundle, turning every failure into one clear error.
 *
 * @param steps - Loader and bundler (injectable for the failure table below)
 * @returns The launched browser and the built bundle / 起動したブラウザとバンドル
 * @throws {Error} naming the step that failed; never resolves with a missing browser
 */
async function prepareBrowser(steps: BrowserSteps): Promise<{ browser: Browser; bundle: string }> {
  let pw: ReturnType<BrowserSteps['loadPlaywright']>;
  try {
    pw = steps.loadPlaywright();
  } catch (e) {
    throw new Error(`playwright-core could not be loaded: ${String(e)}`);
  }
  let launched: Browser;
  try {
    launched = (await pw.chromium.launch({ headless: true })) as Browser;
  } catch (e) {
    throw new Error(`Chromium could not be launched: ${String(e)}`);
  }
  try {
    return { browser: launched, bundle: await steps.build() };
  } catch (e) {
    await launched.close().catch(() => undefined);
    throw new Error(`the component bundle could not be built: ${String(e)}`);
  }
}

// NOTE: the GitHub 'Check Frontend' job installs only frontend deps (no backend playwright-core, no
// Chromium), so the real-browser suite is shown as skipped there. Locally it still fails when unavailable.
/**
 * Decides whether the real-browser suite is skipped in the given environment.
 *
 * @param env - Environment variables to judge / 判定する環境変数
 * @returns true when the suite must be skipped / スキップする場合は true
 */
function shouldSkipBrowser(env: Record<string, string | undefined>): boolean {
  return env.RAPITAS_SKIP_BROWSER_TESTS === '1' || env.GITHUB_ACTIONS === 'true';
}

/**
 * Prepares the browser unless the environment opts out of the real-browser suite.
 *
 * @param env - Environment variables to judge / 判定する環境変数
 * @param steps - Loader and bundler / 読み込みとバンドルの手順
 * @returns null when skipped, else the prepared browser and bundle / スキップ時は null
 * @throws {Error} when not skipped and a step fails / スキップせず手順が失敗した場合
 */
async function prepareUnlessSkipped(
  env: Record<string, string | undefined>,
  steps: BrowserSteps,
): Promise<{ browser: Browser; bundle: string } | null> {
  return shouldSkipBrowser(env) ? null : prepareBrowser(steps);
}

describe('prepareBrowser failure table', () => {
  const ok = { chromium: { launch: async () => ({ close: async () => undefined }) } };
  it.each([
    {
      name: 'playwright-core is missing',
      steps: {
        loadPlaywright: () => {
          throw new Error('Cannot find module');
        },
        build: async () => '',
      },
      message: 'playwright-core could not be loaded',
    },
    {
      name: 'Chromium is not installed',
      steps: {
        loadPlaywright: () => ({
          chromium: {
            launch: async () => {
              throw new Error('Executable does not exist');
            },
          },
        }),
        build: async () => '',
      },
      message: 'Chromium could not be launched',
    },
    {
      name: 'esbuild cannot be resolved or the bundle fails',
      steps: {
        loadPlaywright: () => ok,
        build: async () => {
          throw new Error('Cannot find module esbuild');
        },
      },
      message: 'the component bundle could not be built',
    },
  ])('rejects instead of skipping when $name', async ({ steps, message }) => {
    await expect(prepareBrowser(steps)).rejects.toThrow(message);
  });
});

describe('browser skip branch', () => {
  const unloadable = () => ({
    loadPlaywright: vi.fn((): ReturnType<BrowserSteps['loadPlaywright']> => {
      throw new Error('Cannot find module');
    }),
    build: async () => '',
  });

  it('skips without preparing the browser when GITHUB_ACTIONS is true', async () => {
    const steps = unloadable();
    await expect(prepareUnlessSkipped({ GITHUB_ACTIONS: 'true' }, steps)).resolves.toBeNull();
    expect(steps.loadPlaywright).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'unset', env: {} },
    { label: 'empty', env: { GITHUB_ACTIONS: '' } },
    { label: 'false', env: { GITHUB_ACTIONS: 'false' } },
    { label: 'TRUE', env: { GITHUB_ACTIONS: 'TRUE' } },
  ])('fails instead of skipping when GITHUB_ACTIONS is $label', async ({ env }) => {
    await expect(prepareUnlessSkipped(env, unloadable())).rejects.toThrow(
      'playwright-core could not be loaded',
    );
  });
});

/** Stand-in steps for ScreenMockViewer.browser-entry.test: records the launch, opens no page. */
function probeSteps(marker: string): BrowserSteps {
  const launch = async () => {
    appendFileSync(marker, 'launched');
    return {
      newPage: async () => Promise.reject(new Error('entry probe has no page')),
      close: async () => undefined,
    };
  };
  return { loadPlaywright: () => ({ chromium: { launch } }), build: async () => '' };
}

beforeAll(async () => {
  // NOTE: the probe variable is set only by the entry test's child run, to observe this hook.
  const marker = process.env.RAPITAS_BROWSER_ENTRY_PROBE;
  const steps: BrowserSteps = marker
    ? probeSteps(marker)
    : {
        loadPlaywright: () =>
          req(path.resolve(SRC, '../../rapitas-backend/node_modules/playwright-core')),
        build: buildBundle,
      };
  const prepared = await prepareUnlessSkipped(process.env, steps);
  if (!prepared) return;
  browser = prepared.browser;
  bundle = prepared.bundle;
}, 120_000);

afterAll(async () => {
  await browser?.close();
}, 60_000);

async function openPage(): Promise<Page> {
  const page = await browser!.newPage();
  // Only the layout classes this file relies on (Tailwind is not bundled here).
  await page.setContent(
    '<!doctype html><style>[data-testid="screen-mock-viewer-scroll"]{max-height:32rem;overflow:auto}' +
      '.relative{position:relative}.block{display:block}.w-full{width:100%}.h-\\[28rem\\]{height:28rem}' +
      '.absolute{position:absolute}.invisible{visibility:hidden}</style><body><div id="root"></div></body>',
  );
  await page.addScriptTag({ content: bundle });
  await page.waitForSelector(TID('screen-mock-chooser'));
  return page;
}

describe.skipIf(shouldSkipBrowser(process.env))('ScreenMockViewer in a real browser', () => {
  // NOTE: Replaces the test of Escape returning to the three-up list, which was removed
  // (user request, 2026-12-17): there is one frame, and Escape leaves it in place.
  it('shows one frame, and Escape after clicking the mock leaves the viewer in place', async () => {
    const page = await openPage();
    await page.click(TID('screen-mock-viewer-tab-mock-2'));
    await page.click(TID('screen-mock-viewer-scroll'), { position: { x: 60, y: 40 } });
    await page.keyboard.press('Escape');
    expect(await page.locator(TID('screen-mock-viewer')).count()).toBe(1);
    expect(await page.locator('iframe').count()).toBe(1);
    expect(await page.locator(TID('screen-mock-open-mock-2')).count()).toBe(0);
  }, 60_000);

  it('Tab never enters the iframe and reaches the choose button, Enter sends once', async () => {
    const page = await openPage();
    await page.click(TID('screen-mock-viewer-tab-mock-3'));
    await page.waitForSelector(TID('screen-mock-viewer'));
    const seen: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      const active = await page.evaluate(ACTIVE);
      seen.push(active);
      if (active === 'screen-mock-viewer-select') break;
    }
    expect(seen).not.toContain('IFRAME');
    expect(seen[seen.length - 1]).toBe('screen-mock-viewer-select');
    await page.keyboard.press('Enter');
    const sent = await page.evaluate('window.__sent');
    expect(sent).toEqual([
      ['chosenAnswer|mock-3|狙い3', [{ questionId: 'screen-mock-r1', selectedKey: 'mock-3' }]],
    ]);
  }, 60_000);

  it('arrow keys switch mocks after clicking the mock', async () => {
    const page = await openPage();
    await page.click(TID('screen-mock-viewer-tab-mock-1'));
    await page.waitForSelector(TID('screen-mock-viewer'));
    await page.click(TID('screen-mock-viewer-scroll'), { position: { x: 60, y: 40 } });
    await page.keyboard.press('ArrowRight');
    expect(
      await page.evaluate(
        `document.querySelector('[data-testid="screen-mock-viewer-frame"]').title`,
      ),
    ).toBe('iframeTitle|2');
  }, 60_000);

  // Table of lengths: the end button sits after a spacer of this many px.
  //  mock-1: short, visible at once. mock-2: ends right at the first 1200px page edge.
  //  mock-3: 3000px, needs several pages to be loaded while scrolling.
  it.each([
    { id: 'mock-1', spacer: 0, needsScroll: false },
    { id: 'mock-2', spacer: 1150, needsScroll: true },
    { id: 'mock-3', spacer: 3000, needsScroll: true },
  ])(
    'the end of a $spacer px mock ($id) can be reached and is on screen',
    async ({ id, needsScroll }) => {
      const page = await openPage();
      await page.click(TID(`screen-mock-viewer-tab-${id}`));
      await page.waitForSelector(TID('screen-mock-viewer'));
      const BOX = '[data-testid="screen-mock-viewer-scroll"]';
      // End button must be inside the scroll box AND inside the browser viewport.
      const onScreen = async () => {
        let end: { y: number; height: number } | null = null;
        for (const f of page.frames()) {
          const el = await f.frameElement().catch(() => null);
          if (el && (await el.getAttribute('data-testid')) === 'screen-mock-viewer-frame') {
            end = await f.locator('#end').boundingBox();
          }
        }
        const geo = JSON.parse(
          (await page.evaluate(
            `JSON.stringify({ r: document.querySelector('${BOX}').getBoundingClientRect(), vh: window.innerHeight })`,
          )) as string,
        ) as { r: { top: number; bottom: number }; vh: number };
        if (!end) return false;
        const top = Math.max(geo.r.top, 0);
        const bottom = Math.min(geo.r.bottom, geo.vh);
        return end.y >= top && end.y + end.height <= bottom + 1;
      };
      if (needsScroll) expect(await onScreen()).toBe(false);
      // Read like a person: scroll the box a little at a time; the frame lengthens by one
      // page each time the bottom of the loaded part is reached.
      let reached = await onScreen();
      for (let i = 0; i < 80 && !reached; i++) {
        await page.evaluate(`document.querySelector('${BOX}').scrollBy(0, 300)`);
        await page.waitForTimeout(60);
        reached = await onScreen();
      }
      expect(reached).toBe(true);
      // The one viewer frame runs scripts and nothing else: never same-origin.
      expect(
        await page.evaluate(
          `JSON.stringify(Array.from(document.querySelectorAll('iframe')).map((f) => f.getAttribute('sandbox')))`,
        ),
      ).toBe('["allow-scripts"]');
    },
    90_000,
  );

  // The frame is as tall as the mock: scrolling stops at the end instead of running on into
  // blank pages. Every mock here carries a script that would add 5000px if it ran, so these
  // bounds also prove the policy stops a script written inside the mock (checked by loosening
  // script-src to 'unsafe-inline': both rows fail).
  it.each([
    { id: 'mock-1', min: 40, max: 400 },
    { id: 'mock-3', min: 3040, max: 3400 },
  ])(
    'the frame of $id ends where the mock ends, however far the box is scrolled',
    async ({ id, min, max }) => {
      const page = await openPage();
      await page.click(TID(`screen-mock-viewer-tab-${id}`));
      await page.waitForSelector(TID('screen-mock-viewer'));
      const height = async () =>
        (await page.evaluate(
          `document.querySelector('[data-testid="screen-mock-viewer-frame"]').getBoundingClientRect().height`,
        )) as number;
      let h = await height();
      for (let i = 0; i < 50 && (h < min || h > max); i++) {
        await page.waitForTimeout(100);
        h = await height();
      }
      expect(h).toBeGreaterThanOrEqual(min);
      expect(h).toBeLessThanOrEqual(max);
      for (let i = 0; i < 30; i++) {
        await page.evaluate(
          `document.querySelector('[data-testid="screen-mock-viewer-scroll"]').scrollBy(0, 600)`,
        );
        await page.waitForTimeout(30);
      }
      expect(await height()).toBe(h);
    },
    90_000,
  );
});
