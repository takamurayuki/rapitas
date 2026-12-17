// @vitest-environment node
/**
 * ScreenMockComments.browser.test
 *
 * Real-Chromium tests of place comments: the real chooser is bundled with esbuild and driven
 * with real mouse clicks and drags over the transparent layer. Pins that a click rings the
 * element under it, that dragging a handle changes what the comment points at (exactly one
 * element, several, only the outer of nested ones, and "part of" an element when none fits),
 * and that through all of it the frame stays inert, sandboxed to allow-scripts, and a script
 * written inside the mock does not run.
 * NOTE: Skipped only by RAPITAS_SKIP_BROWSER_TESTS=1 or on GitHub Actions (no Chromium there),
 * as in ScreenMockViewer.browser.test.ts; otherwise a missing browser FAILS the suite.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

const req = createRequire(import.meta.url);
const SRC = path.resolve(__dirname, '../..');
const WORKFLOW = path.resolve(__dirname);

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Page {
  setContent(html: string): Promise<void>;
  addScriptTag(o: { content: string }): Promise<unknown>;
  click(selector: string): Promise<void>;
  evaluate<T>(fn: string): Promise<T>;
  waitForSelector(selector: string): Promise<unknown>;
  waitForFunction(fn: string): Promise<unknown>;
  locator(selector: string): { boundingBox(): Promise<Box | null>; count(): Promise<number> };
  mouse: {
    click(x: number, y: number): Promise<void>;
    move(x: number, y: number, o?: { steps: number }): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
  };
  frames(): { evaluate<T>(fn: string): Promise<T> }[];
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
const TID = (id: string) => `[data-testid="${id}"]`;

// The mock: absolutely placed blocks in a 700x470 box. `wrap` holds `inner`; the script in the
// body would stamp `data-ran` on the body if the policy let it run.
const MOCK_HTML =
  '<!doctype html><body style="margin:0"><div style="position:relative;width:700px;height:470px">' +
  '<div style="position:absolute;left:20px;top:20px;width:200px;height:50px">A</div>' +
  '<div style="position:absolute;left:350px;top:20px;width:100px;height:50px">B1</div>' +
  '<div style="position:absolute;left:470px;top:20px;width:100px;height:50px">B2</div>' +
  '<div style="position:absolute;left:20px;top:100px;width:300px;height:100px">' +
  '<p style="position:absolute;left:10px;top:10px;width:100px;height:30px;margin:0">inner</p></div>' +
  '<div style="position:absolute;left:20px;top:250px;width:400px;height:100px">big</div>' +
  // `back` is wholly covered by `front`, which is painted after it.
  '<div style="position:absolute;left:600px;top:100px;width:50px;height:50px">hidden</div>' +
  '<div style="position:absolute;left:590px;top:90px;width:100px;height:100px;background:#ccc">front</div>' +
  // Eleven small blocks side by side, for the "ten and the rest" case.
  Array.from(
    { length: 11 },
    (_, k) =>
      `<i style="position:absolute;display:block;left:${20 + 25 * k}px;top:420px;width:20px;height:20px"></i>`,
  ).join('') +
  '</div><script>document.body.setAttribute("data-ran","1")</' +
  'script></body>';

async function buildBundle(): Promise<string> {
  const viteDir = path.dirname(req.resolve('vite/package.json'));
  const esbuild = req(req.resolve('esbuild', { paths: [viteDir] })) as Esbuild;
  const entry = `
    import { createRoot } from 'react-dom/client';
    import { ScreenMockChooser } from '${WORKFLOW.replace(/\\/g, '/')}/ScreenMockChooser';
    const html = ${JSON.stringify(MOCK_HTML)};
    const mocks = [1, 2, 3].map((n) => ({ id: 'mock-' + n, summary: '狙い' + n, html }));
    window.__sent = [];
    createRoot(document.getElementById('root')).render(
      <ScreenMockChooser questionId="screen-mock-r1" mocks={mocks} submitting={false}
        onSubmit={(...args) => window.__sent.push(args)} />);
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
        setup(b: {
          onResolve(o: object, cb: () => object): void;
          onLoad(o: object, cb: () => object): void;
        }) {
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

const SKIP_BROWSER =
  process.env.RAPITAS_SKIP_BROWSER_TESTS === '1' || process.env.GITHUB_ACTIONS === 'true';

beforeAll(async () => {
  if (SKIP_BROWSER) return;
  let pw: { chromium: { launch(o: { headless: boolean }): Promise<unknown> } };
  try {
    pw = req(path.resolve(SRC, '../../rapitas-backend/node_modules/playwright-core'));
  } catch (e) {
    throw new Error(`playwright-core could not be loaded: ${String(e)}`);
  }
  try {
    browser = (await pw.chromium.launch({ headless: true })) as Browser;
  } catch (e) {
    throw new Error(`Chromium could not be launched: ${String(e)}`);
  }
  try {
    bundle = await buildBundle();
  } catch (e) {
    await browser.close().catch(() => undefined);
    throw new Error(`the component bundle could not be built: ${String(e)}`);
  }
}, 120_000);

afterAll(async () => {
  await browser?.close();
}, 60_000);

async function openPage(): Promise<Page> {
  const page = await browser!.newPage();
  // Only the layout classes the layer relies on (Tailwind is not bundled here).
  await page.setContent(
    '<!doctype html><style>[data-testid="screen-mock-viewer-scroll"]{max-height:32rem;overflow:auto}' +
      '.relative{position:relative}.block{display:block}.w-full{width:100%}.absolute{position:absolute}' +
      '.inset-0{top:0;left:0;right:0;bottom:0}.pointer-events-none{pointer-events:none}' +
      '.pointer-events-auto{pointer-events:auto}.z-10{z-index:10}.z-20{z-index:20}' +
      '[data-testid^="screen-mock-comment-handle"]{width:10px;height:10px;background:#fff;border:1px solid #46e;' +
      'transform:translate(-50%,-50%)}[data-testid="screen-mock-comment-draft"]{border:2px solid #46e;box-sizing:border-box}' +
      '</style><body><div id="root"></div></body>',
  );
  await page.addScriptTag({ content: bundle });
  await page.waitForSelector(TID('screen-mock-chooser'));
  // The layer takes clicks only once the frame has reported its height.
  await page.waitForFunction(
    `document.querySelector('[data-testid="screen-mock-viewer-frame"]').getBoundingClientRect().height < 1000`,
  );
  return page;
}

async function layerBox(page: Page): Promise<Box> {
  const box = await page.locator(TID('screen-mock-comment-layer')).boundingBox();
  if (!box) throw new Error('no layer');
  return box;
}
/** Click the mock at (x, y) in its own coordinates, through the layer. */
async function clickMock(page: Page, x: number, y: number): Promise<void> {
  const box = await layerBox(page);
  await page.mouse.click(box.x + x, box.y + y);
  await page.waitForSelector(TID('screen-mock-comment-draft'));
}
/** Drag a handle of the open rectangle by (dx, dy) and wait for the new answer. */
async function dragHandle(page: Page, handle: string, dx: number, dy: number): Promise<void> {
  const h = await page.locator(TID(`screen-mock-comment-handle-${handle}`)).boundingBox();
  if (!h) throw new Error('no handle');
  const cx = h.x + h.width / 2;
  const cy = h.y + h.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + dx, cy + dy, { steps: 6 });
  await page.mouse.up();
}
const heading = (page: Page) =>
  page.evaluate<string>(
    `document.querySelector('[data-testid="screen-mock-comment-heading"]').textContent`,
  );
const draftRect = (page: Page) =>
  page.evaluate<number[]>(
    `(() => { const s = document.querySelector('[data-testid="screen-mock-comment-draft"]').style; return [s.left, s.top, s.width, s.height].map(parseFloat); })()`,
  );
const waitHeading = (page: Page, text: string) =>
  page.waitForFunction(
    `document.querySelector('[data-testid="screen-mock-comment-heading"]')?.textContent === ${JSON.stringify(text)}`,
  );

/** The frame must stay inert and allow-scripts only, and the mock's own script must not run. */
async function expectFrameUntouched(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      `JSON.stringify(Array.from(document.querySelectorAll('iframe')).map((f) => [f.hasAttribute('inert'), f.getAttribute('sandbox')]))`,
    ),
  ).toBe('[[true,"allow-scripts"]]');
  const ran = await Promise.all(
    page
      .frames()
      .slice(1)
      .map((f) => f.evaluate<string | null>(`document.body.getAttribute('data-ran')`)),
  );
  expect(ran).toEqual([null]);
}

describe.skipIf(SKIP_BROWSER)('place comments in a real browser', () => {
  it('a click rings exactly the element under it and opens the box', async () => {
    const page = await openPage();
    await expectFrameUntouched(page);
    await clickMock(page, 60, 40);
    expect(await draftRect(page)).toEqual([20, 20, 200, 50]);
    expect(await heading(page)).toBe('headingElement|div|A');
    expect(await page.locator(TID('screen-mock-comment-text')).count()).toBe(1);
    await expectFrameUntouched(page);
  }, 60_000);

  it('dragging a handle over two elements points at both', async () => {
    const page = await openPage();
    await clickMock(page, 380, 40);
    expect(await heading(page)).toBe('headingElement|div|B1');
    await dragHandle(page, 'e', 130, 0);
    await waitHeading(page, 'headingMany|2|div');
    expect((await draftRect(page))[2]).toBeGreaterThan(200);
    await expectFrameUntouched(page);
  }, 60_000);

  it('selects only the outermost fully contained elements', async () => {
    const page = await openPage();
    await clickMock(page, 300, 190);
    expect(await heading(page)).toBe('headingElement|div|inner');
    // Grow a little: the rectangle now holds the wrapper and, inside it, the paragraph.
    await dragHandle(page, 'se', 10, 10);
    await page.waitForFunction(
      `document.querySelector('[data-testid="screen-mock-comment-draft"]').style.width === '310px'`,
    );
    expect(await heading(page)).toBe('headingElement|div|inner');
    await expectFrameUntouched(page);
  }, 60_000);

  it('falls back to part of the innermost element when none fits whole', async () => {
    const page = await openPage();
    await clickMock(page, 200, 300);
    expect(await heading(page)).toBe('headingElement|div|big');
    await dragHandle(page, 'se', -120, -50);
    await waitHeading(page, 'headingPartial|headingElement|div|big');
    await expectFrameUntouched(page);
  }, 60_000);

  it('saves the place and sends it with the chosen mock', async () => {
    const page = await openPage();
    await clickMock(page, 60, 40);
    await page.evaluate(
      `(() => { const t = document.querySelector('[data-testid="screen-mock-comment-text"]'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, '大きくする'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
    await page.click(TID('screen-mock-comment-save'));
    await page.waitForSelector(TID('screen-mock-comment-rect-1'));
    await page.click(TID('screen-mock-viewer-select'));
    const sent = JSON.parse(await page.evaluate<string>('JSON.stringify(window.__sent)')) as [
      string,
      { selectedKey: string }[],
      { text: string; target: { partial: boolean; elements: { tag: string; text: string }[] } }[],
    ][];
    expect(sent).toHaveLength(1);
    expect(sent[0][1][0].selectedKey).toBe('mock-1');
    expect(sent[0][2][0].text).toBe('大きくする');
    expect(sent[0][2][0].target.elements[0]).toMatchObject({ tag: 'div', text: 'A' });
    await expectFrameUntouched(page);
  }, 60_000);

  it('keeps one element when a drag ends on exactly that element', async () => {
    const page = await openPage();
    await clickMock(page, 60, 40);
    await dragHandle(page, 'se', 10, 10);
    await page.waitForFunction(
      `document.querySelector('[data-testid="screen-mock-comment-draft"]').style.width === '210px'`,
    );
    expect(await heading(page)).toBe('headingElement|div|A');
    await expectFrameUntouched(page);
  }, 60_000);

  it('picks the element painted on top, not the smaller one it covers', async () => {
    const page = await openPage();
    await clickMock(page, 620, 120);
    expect(await heading(page)).toBe('headingElement|div|front');
    expect(await draftRect(page)).toEqual([590, 90, 100, 100]);
    await expectFrameUntouched(page);
  }, 60_000);

  it('keeps ten elements and counts the rest', async () => {
    const page = await openPage();
    await clickMock(page, 30, 430);
    await dragHandle(page, 'e', 260, 0);
    await page.waitForFunction(
      `(document.querySelector('[data-testid="screen-mock-comment-heading"]')?.textContent ?? '').includes('headingMore|1')`,
    );
    expect(await heading(page)).toContain('headingMany|10|i');
    await expectFrameUntouched(page);
  }, 60_000);

  it('keeps the box clear of the rectangle even with the over-limit warning showing', async () => {
    const page = await openPage();
    // The last row of small blocks sits at the bottom, so the box goes above its rectangle.
    await clickMock(page, 30, 430);
    await page.evaluate(
      `(() => { const t = document.querySelector('[data-testid="screen-mock-comment-text"]'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, 'a'.repeat(1001)); t.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
    await page.waitForSelector('[role="alert"]');
    const gap = await page.evaluate<number>(
      `document.querySelector('[data-testid="screen-mock-comment-draft"]').getBoundingClientRect().top - document.querySelector('[data-testid="screen-mock-comment-popover"]').getBoundingClientRect().bottom`,
    );
    expect(gap).toBeGreaterThanOrEqual(0);
  }, 60_000);
});
