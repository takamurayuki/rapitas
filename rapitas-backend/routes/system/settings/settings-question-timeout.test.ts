/**
 * settings-question-timeout.test
 *
 * PATCH /settings saves questionAutoAnswerEnabled / questionAutoAnswerMinutes
 * through the real Elysia body schema (undeclared fields would be stripped),
 * refuses minutes outside 5..240 without failing the request, keeps the value
 * across a re-read, and GET reports the env override (task 1654).
 */
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const mockPrisma = {
  userSettings: {
    findFirst: mock(() => Promise.resolve({ id: 1 } as Record<string, unknown> | null)),
    create: mock(() => Promise.resolve({ id: 1 })),
    update: mock(() => Promise.resolve({ id: 1 } as Record<string, unknown>)),
  },
};
mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: mockPrisma,
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));
mock.module('../../../utils/common/encryption', () => ({
  encrypt: (value: string) => `encrypted_${value}`,
  decrypt: (value: string) => value.replace('encrypted_', ''),
  maskApiKey: (value: string) => `${value.slice(0, 4)}****`,
}));
mock.module('../../../utils/ai-client', () => ({
  getApiKeyForProvider: mock(() => Promise.resolve(null)),
}));

const { settingsRoutes } = await import('../settings');

const savedDir = process.env.RAPITAS_DATA_DIR;
const savedEnvMs = process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
let dir: string;
let app: Elysia;

async function patch(body: Record<string, unknown>) {
  const res = await app.handle(
    new Request('http://localhost/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function get() {
  const res = await app.handle(new Request('http://localhost/settings'));
  return (await res.json()) as Record<string, unknown>;
}
const onDisk = () =>
  JSON.parse(readFileSync(join(dir, '.question-auto-answer.json'), 'utf8')) as Record<
    string,
    unknown
  >;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qt-route-'));
  process.env.RAPITAS_DATA_DIR = dir;
  delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  app = new Elysia().use(settingsRoutes) as unknown as Elysia;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = savedDir;
  if (savedEnvMs === undefined) delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  else process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = savedEnvMs;
});

describe('PATCH /settings — question auto-answer', () => {
  test('GET の既定は有効・15分・上書きなし', async () => {
    const body = await get();
    expect(body.questionAutoAnswerEnabled).toBe(true);
    expect(body.questionAutoAnswerMinutes).toBe(15);
    expect(body.questionAutoAnswerMinutesEnvOverride).toBeNull();
  });

  test('30分を保存し、読み込み直しても（再起動後も）残る', async () => {
    const { status, body } = await patch({ questionAutoAnswerMinutes: 30 });
    expect(status).toBe(200);
    expect(body.questionAutoAnswerMinutes).toBe(30);
    expect(onDisk().minutes).toBe(30);
    // A fresh app instance stands in for a restart: the value comes from the file.
    app = new Elysia().use(settingsRoutes) as unknown as Elysia;
    expect((await get()).questionAutoAnswerMinutes).toBe(30);
  });

  test('5 と 240 は保存し、4 と 241 は保存しない（他の項目は保存を続ける）', async () => {
    expect((await patch({ questionAutoAnswerMinutes: 5 })).body.questionAutoAnswerMinutes).toBe(5);
    expect((await patch({ questionAutoAnswerMinutes: 240 })).body.questionAutoAnswerMinutes).toBe(
      240,
    );
    for (const bad of [4, 241]) {
      const { status, body } = await patch({
        questionAutoAnswerMinutes: bad,
        questionAutoAnswerEnabled: false,
      });
      expect(status).toBe(200);
      expect(body.questionAutoAnswerMinutes).toBe(240);
      expect(onDisk().minutes).toBe(240);
      expect(onDisk().enabled).toBe(false);
    }
  });

  test('切り替えを保存する', async () => {
    const { body } = await patch({ questionAutoAnswerEnabled: false });
    expect(body.questionAutoAnswerEnabled).toBe(false);
    expect(onDisk().enabled).toBe(false);
    expect((await get()).questionAutoAnswerEnabled).toBe(false);
  });

  test('環境変数で上書き中なら、その分を返す', async () => {
    process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = String(15 * 60_000);
    expect((await get()).questionAutoAnswerMinutesEnvOverride).toBe(15);
  });
});
