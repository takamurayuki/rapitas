/**
 * screen-mock-result-nomock.test
 *
 * The check before the PR for a task with no chosen mock (#2056): a diff with screen files is
 * shown to a person, over a real git repository and through the production entries
 * (gateScreenMockResult, the CLI gate, the answer and the implementer's section).
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createResultDb, pick, resultPauseMeta } from './screen-mock-result.test-helpers';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db = createResultDb({ chosenMock: false });
let configuredDir: string | null = null;
const prisma = new Proxy(
  {},
  {
    get: (_t, key) =>
      key === 'agentExecutionConfig'
        ? {
            findUnique: async () => (configuredDir ? { workingDirectory: configuredDir } : null),
          }
        : db.prisma[key as keyof typeof db.prisma],
  },
);
mock.module('../../../config', () => ({ prisma, createLogger: () => logger }));
mock.module('../../../config/database', () => ({ prisma }));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../middleware/error-handler', () => ({
  ValidationError: class ValidationError extends Error {},
}));
const written: string[] = [];
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => '# verify body',
  writeWorkflowFile: async (_id: number, _t: string, body: string) => void written.push(body),
}));
mock.module('../../communication/notification-service', () => ({
  createNotification: async () => ({}),
  notifyIntakeQuestionPending: async () => ({}),
}));
const pipeline = mock(async (_p: unknown) => ({}));

const { gateScreenMockResult } = await import('./screen-mock-result-question');
const { gateScreenMockBeforeCliPr } = await import('../workflow-cli-executor-screen-mock-gate');
const { applyScreenMockAnswer, assertScreenMockAnswer } =
  await import('./screen-mock-result-answer');
const { buildChosenMockSection } = await import('./screen-mock-context');
const { PNG_SIGNATURE, fsResultImageIo, readResultImage } =
  await import('./screen-mock-result-image');

const receipt = { taskId: 1919, executionId: null, evaluatedUpdatedAt: new Date(1), review: {} };
const gate = () => gateScreenMockResult({ taskId: 1919, completionReceipt: receipt as never });
const asked = () => db.rows.filter((r) => r.cause === 'screen_result_question');
const captureMissing = () => db.rows.filter((r) => r.cause === 'screen_result_capture_missing');
const view = () =>
  JSON.parse(/```json:screen-result\n([\s\S]*?)\n```/.exec(written.at(-1)!)![1]) as {
    htmlBase64: string | null;
    imageUrl: string | null;
    darkImageUrl: string | null;
  };
const answer = (key: string, text = '') => ({
  taskId: 1919,
  actor: 'user',
  answer: text,
  selections: pick(key),
  meta: resultPauseMeta(1),
  resumePipeline: pipeline,
});

let dir: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    stdio: 'pipe',
  });
const write = (file: string, body: string | Buffer = 'x') => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
};
/** A screenshot of the given size; a signed one starts with (as much as fits of) the PNG header. */
const shoot = (bytes: number, signed = true) => {
  const body = Buffer.alloc(bytes, 1);
  if (signed) PNG_SIGNATURE.copy(body, 0, 0, Math.min(bytes, PNG_SIGNATURE.length));
  write('.wf-screens/result.png', body);
};
/** What the image window answers for the same file. */
const served = async () =>
  (await readResultImage(1919, 'result', { ...fsResultImageIo, worktreeOf: async () => dir })).kind;

beforeEach(() => {
  db = createResultDb({ chosenMock: false });
  configuredDir = null;
  dir = mkdtempSync(join(tmpdir(), 'screen-nomock-'));
  git('init', '-q', '-b', 'main');
  write('README.md');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'task');
  db.state.worktreePath = dir;
  written.length = 0;
  pipeline.mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('gateScreenMockResult without a chosen mock', () => {
  it('asks with the captured image when the diff has a screen file', async () => {
    write('src/pages/SettingsPage.tsx');
    shoot(64);
    expect(await gate()).toBe('asked');
    expect(asked()).toHaveLength(1);
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    expect(written[0]).toContain('src/pages/SettingsPage.tsx');
    expect(written[0]).toContain('モックは選んでいません');
    expect(written[0]).toContain('付けた画像');
    expect(written[0]).not.toContain('実際の画面を開いて');
    expect(written[0]).toContain('"requiresOperatorAction":true');
    expect(view().htmlBase64).toBeNull();
    expect(view().imageUrl).not.toBeNull();
  });

  it('holds without a question when the diff has a screen file and no image', async () => {
    write('src/pages/SettingsPage.tsx');
    expect(await gate()).toBe('held');
    expect(asked()).toHaveLength(0);
    expect(captureMissing()).toHaveLength(1);
    expect(written).toHaveLength(0);
    expect(db.state.task.workflowStatus).toBe('verify_done');
  });

  it('holds a no-mock task without a worktree', async () => {
    write('src/A.tsx');
    shoot(64);
    // The diff is still read from the configured directory; the image window has no worktree.
    db.state.worktreePath = null;
    configuredDir = dir;
    expect(await gate()).toBe('held');
    expect(asked()).toHaveLength(0);
  });

  it('lists the first 20 files and the total', async () => {
    for (let i = 10; i < 35; i++) write(`src/P${i}.tsx`);
    shoot(64);
    await gate();
    expect(written[0]).toContain('25 件');
    expect(written[0]).toContain('src/P29.tsx');
    expect(written[0]).not.toContain('src/P30.tsx');
  });

  it('types and tests only stay quiet', async () => {
    write('src/types.ts');
    write('src/a.d.ts');
    write('src/A.test.tsx');
    expect(await gate()).toBe('pass');
    expect(db.rows).toHaveLength(0);
    expect(written).toHaveLength(0);
  });

  it.each([
    [0, true, false],
    [1, true, false],
    [7, true, false],
    [8, true, true],
    [5 * 1024 * 1024, true, true],
    [5 * 1024 * 1024 + 1, true, false],
    [64, false, false],
  ])(
    'offers the image only within the served range: %i bytes, signed %p',
    async (bytes, signed, offered) => {
      write('src/A.tsx');
      shoot(bytes, signed);
      expect(await gate()).toBe(offered ? 'asked' : 'held');
      expect(asked()).toHaveLength(offered ? 1 : 0);
      if (offered) expect(view().imageUrl).not.toBeNull();
      expect((await served()) === 'ok').toBe(offered);
    },
  );

  it('unreadable diff holds without an image and asks with one', async () => {
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    expect(await gate()).toBe('held');
    expect(asked()).toHaveLength(0);
    shoot(64);
    expect(await gate()).toBe('asked');
    expect(written[0]).toContain('差分を読めなかった');
  });

  it('two gate calls ask once', async () => {
    write('src/A.tsx');
    expect(await Promise.all([gate(), gate()])).toEqual(['held', 'held']);
    // A hold changes no status, so each call records its own stop row (as with a chosen mock).
    expect(captureMissing()).toHaveLength(2);
    expect(asked()).toHaveLength(0);
    shoot(64);
    expect(await Promise.all([gate(), gate()])).toEqual(['asked', 'asked']);
    expect(asked()).toHaveLength(1);
    expect(written).toHaveLength(1);
  });

  it('CLI gate holds a no-mock screen diff without an image', async () => {
    db.state.task.workflowStatus = 'in_progress';
    write('src/A.vue');
    expect(await gateScreenMockBeforeCliPr(1919, receipt as never, 'in_progress')).toBe(
      'in_progress',
    );
    expect(asked()).toHaveLength(0);
    expect(captureMissing()).toHaveLength(1);
  });

  it('CLI gate asks for a no-mock screen diff', async () => {
    db.state.task.workflowStatus = 'in_progress';
    write('src/A.vue');
    shoot(64);
    expect(await gateScreenMockBeforeCliPr(1919, receipt as never, 'in_progress')).toBe(
      'awaiting_question',
    );
    expect(asked()).toHaveLength(1);
  });
});

describe('answers to a no-mock result check', () => {
  beforeEach(async () => {
    write('src/A.tsx');
    shoot(64);
    await gate();
  });

  it('refuses anything but a person', () => {
    expect(() => assertScreenMockAnswer({ ...answer('ok'), actor: 'system' })).toThrow();
  });

  it('ok publishes once and the next gate passes', async () => {
    expect(await applyScreenMockAnswer(answer('ok'))).toBe('confirmed');
    await new Promise((r) => setTimeout(r, 30));
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect(await gate()).toBe('pass');
  });

  it('fix reason reaches the implementer without a mock', async () => {
    expect(await buildChosenMockSection(1919, 'implementer', 'ja')).toBe('');
    expect(await applyScreenMockAnswer(answer('fix', '一覧が崩れている'))).toBe('resume');
    expect(await buildChosenMockSection(1919, 'implementer', 'ja')).toContain('一覧が崩れている');
    expect(await buildChosenMockSection(1919, 'planner', 'ja')).toBe('');
    db.state.task.workflowStatus = 'verify_done';
    // The answer removed the old image, so the next check needs a new capture.
    expect(await gate()).toBe('held');
    shoot(64);
    expect(await gate()).toBe('asked');
    expect(asked()).toHaveLength(2);
  });
});

describe('the capture instruction for a verifier without a chosen mock', () => {
  it.each(['ja', 'en'] as const)('asks for the images and the URL path (%s)', async (language) => {
    write('src/A.tsx');
    const section = await buildChosenMockSection(1919, 'verifier', language);
    expect(section).toContain('.wf-screens/result.png');
    expect(section).toContain('.wf-screens/result-dark.png');
    expect(section).toContain(language === 'ja' ? 'URL のパス' : 'URL path');
    expect(section).toContain('verify.md');
  });

  it('stays out without a screen diff, and for the other roles', async () => {
    write('src/types.ts');
    expect(await buildChosenMockSection(1919, 'verifier', 'ja')).toBe('');
    write('src/A.tsx');
    expect(await buildChosenMockSection(1919, 'planner', 'ja')).toBe('');
    expect(await buildChosenMockSection(1919, 'implementer', 'ja')).toBe('');
  });

  it('is given when the diff cannot be read', async () => {
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    expect(await buildChosenMockSection(1919, 'verifier', 'ja')).toContain('# 画面の撮影');
  });

  it('is not added for a task with a chosen mock', async () => {
    db = createResultDb();
    write('src/A.tsx');
    expect(await buildChosenMockSection(1919, 'verifier', 'ja')).not.toContain('# 画面の撮影');
  });
});
