/**
 * screen-mock-result-question.no-screen-diff.test
 *
 * The result question of a task whose diff has no screen file (#2311): with a chosen mock it is
 * asked with the code diff instead of a screenshot; every other case keeps its earlier outcome.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResultDb } from './screen-mock-result.test-helpers';
import type { ScreenDiff } from './screen-diff-check';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db = createResultDb();
mock.module('../../../config', () => ({
  prisma: new Proxy({}, { get: (_t, key) => db.prisma[key as keyof typeof db.prisma] }),
  createLogger: () => noopLogger,
}));
mock.module('../../../config/logger', () => ({ createLogger: () => noopLogger }));
const written: string[] = [];
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => '# verify body',
  writeWorkflowFile: async (_id: number, _t: string, body: string) => {
    written.push(body);
  },
}));
mock.module('../../communication/notification-service', () => ({
  createNotification: async () => ({}),
  notifyIntakeQuestionPending: async () => ({}),
}));
let diff: ScreenDiff = { kind: 'none' };
mock.module('./screen-diff-check', () => ({ checkScreenDiff: async () => diff }));

const { gateScreenMockResult } = await import('./screen-mock-result-question');
const { PNG_SIGNATURE } = await import('./screen-mock-result-image');
const { gateScreenMockBeforeCliPr } = await import('../workflow-cli-executor-screen-mock-gate');

let dir: string;
const shoot = () => {
  mkdirSync(join(dir, '.wf-screens'), { recursive: true });
  writeFileSync(
    join(dir, '.wf-screens', 'result.png'),
    Buffer.concat([PNG_SIGNATURE, Buffer.alloc(8, 1)]),
  );
};
const view = () =>
  JSON.parse(/```json:screen-result\n([\s\S]*?)\n```/.exec(written[0])![1]) as {
    imageUrl: string | null;
    darkImageUrl: string | null;
    diffUrl?: string;
  };
const gate = () => gateScreenMockResult({ taskId: 1919 });
function use(chosenMock: boolean) {
  db = createResultDb({ chosenMock });
  db.state.worktreePath = dir;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'screen-nodiff-'));
  use(true);
  written.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('gateScreenMockResult without a screen file', () => {
  it('scene 1: screen files keep the image check', async () => {
    diff = { kind: 'screen', files: ['src/A.tsx'], dir, base: 'abc' };
    shoot();
    expect(await gate()).toBe('asked');
    expect(view().imageUrl).toBe('/workflow/tasks/1919/screen-result/result?round=1');
    expect(view()).not.toHaveProperty('diffUrl');
  });

  it('scene 2: no screen file asks with the diff, without a screenshot', async () => {
    diff = { kind: 'none', dir, base: 'abc' };
    expect(await gate()).toBe('asked');
    expect(view()).toMatchObject({
      imageUrl: null,
      darkImageUrl: null,
      diffUrl: '/workflow/tasks/1919/screen-result-diff?round=1',
    });
    expect(written[0]).toContain('画面の画像の代わりにコードの差分を見せます');
    expect(written[0]).toContain('一覧を上に寄せる案');
    expect(written[0]).toContain('このとおりでよい');
  });

  it('scene 2 through the CLI entry: stops at the question with the diff', async () => {
    diff = { kind: 'none', dir, base: 'abc' };
    const receipt = { taskId: 1919, evaluatedUpdatedAt: new Date(1) } as never;
    expect(await gateScreenMockBeforeCliPr(1919, receipt, 'verify_done')).toBe('awaiting_question');
    expect(view().diffUrl).toBe('/workflow/tasks/1919/screen-result-diff?round=1');
  });

  it('scene 3: no mock and no screen file passes', async () => {
    use(false);
    diff = { kind: 'none', dir, base: 'abc' };
    expect(await gate()).toBe('pass');
    expect(written).toHaveLength(0);
  });

  it('scene 5: an unreadable diff keeps the image check', async () => {
    diff = { kind: 'unreadable' };
    expect(await gate()).toBe('held');
    shoot();
    expect(await gate()).toBe('asked');
    expect(view().imageUrl).toContain('/screen-result/result?');
    expect(view()).not.toHaveProperty('diffUrl');
  });

  it('none without a directory keeps the image check', async () => {
    diff = { kind: 'none' };
    expect(await gate()).toBe('held');
  });
});
