/**
 * supervisor-lessons-routes テスト
 *
 * `/knowledge` の下に載せたとき、X-Rapitas-Source: supervisor がなければ 403、あれば取り込みと取り消しを呼ぶ。
 * 不正な教訓は 400、存在しない slug の取り消しは 404 になる（受入条件4）。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

const mockImport = mock(async (_l: unknown[]) => ({
  ok: true,
  results: [{ slug: 's', status: 'created', id: 1 }],
  errors: [] as unknown[],
}));
const mockRevoke = mock(
  async (_s: string) => ({ revoked: true, id: 1 }) as { revoked: boolean; id?: number },
);
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('./supervisor-lessons', () => ({
  importSupervisorLessons: mockImport,
  revokeSupervisorLesson: mockRevoke,
  validateSupervisorLesson: () => ({ ok: true }),
  SUPERVISOR_LESSON_SOURCE: 'supervisor_lesson',
  SUPERVISOR_LESSON_PIN_DAYS: 30,
}));

const { supervisorLessonRoutes } = await import('./supervisor-lessons-routes');
const app = new Elysia({ prefix: '/knowledge' }).use(supervisorLessonRoutes);

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}
const SUP = { 'x-rapitas-source': 'supervisor' };

beforeEach(() => {
  mockImport.mockClear();
  mockRevoke.mockClear();
});

describe('POST /knowledge/supervisor-lessons', () => {
  test('ヘッダーがなければ 403 で、取り込みを呼ばない', async () => {
    const res = await post('/knowledge/supervisor-lessons', { lessons: [{}] });
    expect(res.status).toBe(403);
    expect(mockImport).not.toHaveBeenCalled();
    const wrong = await post(
      '/knowledge/supervisor-lessons',
      { lessons: [{}] },
      { 'x-rapitas-source': 'agent' },
    );
    expect(wrong.status).toBe(403);
  });

  test('ヘッダーがあれば 200 で結果を返す', async () => {
    const res = await post('/knowledge/supervisor-lessons', { lessons: [{ slug: 's' }] }, SUP);
    expect(res.status).toBe(200);
    expect((await res.json()).results[0].status).toBe('created');
    expect(mockImport.mock.calls[0][0]).toEqual([{ slug: 's' }]);
  });

  test('不正な教訓は 400', async () => {
    mockImport.mockImplementationOnce(async () => ({
      ok: false,
      results: [],
      errors: [{ index: 0 }],
    }));
    const res = await post('/knowledge/supervisor-lessons', { lessons: [{}] }, SUP);
    expect(res.status).toBe(400);
  });
});

describe('POST /knowledge/supervisor-lessons/:slug/revoke', () => {
  test('ヘッダーがなければ 403、あれば取り消す', async () => {
    expect((await post('/knowledge/supervisor-lessons/s/revoke', {})).status).toBe(403);
    expect(mockRevoke).not.toHaveBeenCalled();
    const ok = await post('/knowledge/supervisor-lessons/s/revoke', {}, SUP);
    expect(ok.status).toBe(200);
    expect(mockRevoke.mock.calls[0][0]).toBe('s');
  });

  test('存在しない slug は 404', async () => {
    mockRevoke.mockImplementationOnce(async () => ({ revoked: false }));
    expect((await post('/knowledge/supervisor-lessons/x/revoke', {}, SUP)).status).toBe(404);
  });
});
