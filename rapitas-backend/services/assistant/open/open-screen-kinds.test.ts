/**
 * open-screen-kinds.test (task 2294)
 *
 * The screens that need no number, and that the four kinds of task 2272 answer
 * as before. The model and the database are stubbed; workspace scoping is
 * covered by open-screen.test.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

let reply = '{}';

mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: async () => ({ content: reply, tokensUsed: 0 }),
}));

mock.module('../../../config/database', () => ({
  prisma: {
    project: {
      findMany: async () => [],
      findFirst: async () => ({ name: '応用情報' }),
    },
    task: { findFirst: async () => ({ title: '直すタスク' }) },
  },
  ensureDatabaseConnection: async () => {},
}));

const { OPEN_ROUTE_PROMPT, resolveOpenScreen } = await import('./open-screen');
const { routeIntent } = await import('../intent-router');

const NUMBERLESS = ['calendar', 'knowledge', 'concerns', 'ideas'] as const;

beforeEach(() => {
  // Bun loads .env: a developer's opt-in must not make this file call a real local model.
  delete process.env.RAPITAS_AUX_SHADOW_LOCAL;
});

describe('番号の要らない画面', () => {
  test('番号なしの4画面を固定の道筋で返す', async () => {
    for (const screen of NUMBERLESS) {
      expect(await resolveOpenScreen(screen, null)).toEqual({ screen, path: `/${screen}` });
    }
  });

  test('番号なしの画面は番号を無視する', async () => {
    for (const id of [5, 0, -1, '3', undefined]) {
      expect(await resolveOpenScreen('knowledge', id)).toEqual({
        screen: 'knowledge',
        path: '/knowledge',
      });
    }
  });

  test('今の4種類は今のまま', async () => {
    expect(await resolveOpenScreen('notes', null)).toEqual({ screen: 'notes', path: '/notes' });
    expect(await resolveOpenScreen('goals', null)).toEqual({ screen: 'goals', path: '/goals' });
    expect(await resolveOpenScreen('goal', 3)).toEqual({
      screen: 'goal',
      path: '/goals/detail?id=3',
      name: '応用情報',
    });
    expect(await resolveOpenScreen('task', 2262)).toEqual({
      screen: 'task',
      path: '/tasks/2262?showHeader=true',
      name: '直すタスク',
    });
    expect(await resolveOpenScreen('goal', null)).toBeNull();
    expect(await resolveOpenScreen('task', null)).toBeNull();
  });

  test('モデルへの説明に4画面がある', () => {
    for (const screen of NUMBERLESS) {
      expect(OPEN_ROUTE_PROMPT).toContain(`"${screen}"`);
      expect(OPEN_ROUTE_PROMPT).toContain(`- ${screen}: `);
    }
  });

  test('入口から4画面の道筋が返る', async () => {
    for (const screen of NUMBERLESS) {
      reply = JSON.stringify({ intent: 'open', screen, id: null, reason: '開く依頼のため' });
      const out = await routeIntent('それを開いて', false, ['status', 'open']);
      expect(out).toMatchObject({ intent: 'open', open: { screen, path: `/${screen}` } });
    }
  });
});
