/**
 * assistant-query.open.routes.test (task 2294)
 *
 * "〜を開いて" through POST /assistant/route, the production entry: what the
 * client sends has to reach the model's instructions, and the router's `open`
 * has to reach the response.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';

let reply = '{}';
let sentPrompts: string[] = [];

mock.module('../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async (o: { systemPrompt?: string }) => {
      sentPrompts.push(o.systemPrompt ?? '');
      return { content: reply, tokensUsed: 0 };
    },
  }),
);

mock.module('../../config/database', () => ({
  prisma: {
    project: { findMany: async () => [] },
    assistantAction: { create: async () => ({ id: 1 }) },
  },
  ensureDatabaseConnection: async () => {},
}));

const { assistantQueryRoutes } = await import('./assistant-query.routes');
const { OPEN_ROUTE_PROMPT } = await import('../../services/assistant/open/open-screen');

/** What the web client says it can draw. */
const CLIENT = ['status', 'reply', 'operate', 'note', 'open'];

const post = async (text: string) => {
  const res = await assistantQueryRoutes.handle(
    new Request('http://localhost/assistant/route', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, hasOpenTask: false, acceptsIntents: CLIENT }),
    }),
  );
  expect(res.status).toBe(200);
  return res.json();
};

beforeEach(() => {
  // Bun loads .env: a developer's opt-in must not make this file call a real local model.
  delete process.env.RAPITAS_AUX_SHADOW_LOCAL;
  sentPrompts = [];
});

describe('POST /assistant/route で画面を開く', () => {
  test.each([
    ['カレンダーを開いて', 'calendar', '- calendar: カレンダーの画面。id は null'],
    ['知識を開いて', 'knowledge', '- knowledge: 知識の画面。id は null'],
    ['懸念を開いて', 'concerns', '- concerns: 懸念の画面。id は null'],
    ['アイデアを開いて', 'ideas', '- ideas: アイデアの画面。id は null'],
  ])('入口から4画面の道筋が返る (%s)', async (text, screen, line) => {
    reply = JSON.stringify({ intent: 'open', screen, id: null, reason: '開く依頼のため' });

    expect(await post(text)).toEqual({
      success: true,
      routed: true,
      intent: 'open',
      reason: '開く依頼のため',
      open: { screen, path: `/${screen}` },
    });
    // The answer above is given in advance, so what the model was sent is checked apart.
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain(OPEN_ROUTE_PROMPT);
    expect(sentPrompts[0]).toContain(line);
  });
});
