/**
 * screen-mock-result-question.flutter.test
 *
 * The result question of a Flutter screen change (#2346), through the production entry
 * gateScreenMockResult: with a captured image, and with the diff and the reason when none
 * could be taken.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResultDb } from './screen-mock-result.test-helpers';
import type { ScreenDiff } from './screen-diff-check';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db = createResultDb();
const prisma = new Proxy({}, { get: (_t, key) => db.prisma[key as keyof typeof db.prisma] });
mock.module('../../../config', () => ({ prisma, createLogger: () => noopLogger }));
mock.module('../../../config/database', () => ({ prisma }));
mock.module('../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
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
let diff: ScreenDiff = { kind: 'none' };
mock.module('./screen-diff-check', () => ({ checkScreenDiff: async () => diff }));

const real = { ...(await import('./flutter-screen-capture')) };
type Capture = (typeof real)['captureFlutterScreen'];
let fake: Capture | null = null;
const captured: unknown[] = [];
mock.module('./flutter-screen-capture', () => ({
  ...real,
  captureFlutterScreen: async (...args: Parameters<Capture>) => {
    captured.push(args[0]);
    return (fake ?? real.captureFlutterScreen)(...args);
  },
}));

const { gateScreenMockResult } = await import('./screen-mock-result-question');
const { PNG_SIGNATURE } = await import('./screen-mock-result-image');

let dir: string;
const shoot = () => {
  mkdirSync(join(dir, '.wf-screens'), { recursive: true });
  writeFileSync(
    join(dir, '.wf-screens', 'result.png'),
    Buffer.concat([PNG_SIGNATURE, Buffer.alloc(8, 1)]),
  );
};
const succeed: Capture = async () => {
  shoot();
  return { ok: true };
};
const fail: Capture = async () => ({ ok: false, reason: '終了コード 1: boom' });
const view = () =>
  JSON.parse(/```json:screen-result\n([\s\S]*?)\n```/.exec(written[0])![1]) as {
    imageUrl: string | null;
    htmlBase64: string | null;
    diffUrl?: string;
  };
const gate = () => gateScreenMockResult({ taskId: 1919 });
function use(chosenMock: boolean) {
  db = createResultDb({ chosenMock });
  db.state.worktreePath = dir;
}
const screen = (...files: string[]): ScreenDiff => ({ kind: 'screen', files, dir, base: 'HEAD' });
const DART = 'rapitas-mobile/lib/screens/x.dart';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'screen-flutter-'));
  use(true);
  diff = screen(DART);
  fake = null;
  written.length = 0;
  captured.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('gateScreenMockResult for a Flutter screen', () => {
  for (const chosenMock of [true, false]) {
    it(`撮影した画像が質問に出る (mock: ${chosenMock})`, async () => {
      use(chosenMock);
      fake = succeed;
      expect(await gate()).toBe('asked');
      expect(captured).toEqual([{ worktree: dir, base: 'HEAD' }]);
      expect(view().imageUrl).toBe('/workflow/tasks/1919/screen-result/result?round=1');
      expect(view()).not.toHaveProperty('diffUrl');
    });

    it(`撮影が失敗すると差分と理由を出す (mock: ${chosenMock})`, async () => {
      use(chosenMock);
      fake = fail;
      expect(await gate()).toBe('asked');
      expect(view()).toMatchObject({
        imageUrl: null,
        diffUrl: '/workflow/tasks/1919/screen-result-diff?round=1',
      });
      expect(written[0]).toContain('撮れなかった理由: 終了コード 1: boom');
      expect(written[0]).not.toContain('画面のファイルを変えていない');
      expect(written[0]).toContain(chosenMock ? '一覧を上に寄せる案' : 'モックは選んでいません');
    });
  }

  it('撮影の試験が無いと差分と理由を出す', async () => {
    const { execFileSync } = await import('node:child_process');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: dir,
        stdio: 'pipe',
      });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    expect(await gate()).toBe('asked');
    expect(written[0]).toContain('撮影の試験がありません');
    expect(view().diffUrl).toBeDefined();
  });

  it('混在では撮影せず未撮影と書く', async () => {
    diff = screen('src/A.tsx', DART);
    shoot();
    expect(await gate()).toBe('asked');
    expect(captured).toHaveLength(0);
    expect(written[0]).toContain('モバイルの画面は撮っていません');
    expect(view().imageUrl).not.toBeNull();
    expect(view()).not.toHaveProperty('diffUrl');
  });

  it('.tsx だけなら撮影を呼ばず、文面も今までどおり', async () => {
    diff = screen('src/A.tsx');
    shoot();
    expect(await gate()).toBe('asked');
    expect(captured).toHaveLength(0);
    expect(written[0]).not.toContain('モバイル');
  });

  it('画面ファイルが0件なら撮影を呼ばない', async () => {
    diff = screen();
    shoot();
    expect(await gate()).toBe('asked');
    expect(captured).toHaveLength(0);
  });

  it('同時に2回呼んでも撮影は1回', async () => {
    fake = succeed;
    expect(await Promise.all([gate(), gate()])).toEqual(['asked', 'asked']);
    expect(captured).toHaveLength(1);
    expect(written).toHaveLength(1);
  });

  it('撮影中にタスクの状態が変われば質問を出さない', async () => {
    fake = async () => {
      db.state.task.workflowStatus = 'completed';
      shoot();
      return { ok: true };
    };
    expect(await gate()).toBe('held');
    expect(written).toHaveLength(0);
    expect(db.state.task.workflowStatus).toBe('completed');
  });
});
