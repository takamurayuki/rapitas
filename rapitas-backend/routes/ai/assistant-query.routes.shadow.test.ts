/**
 * assistant-query.routes.shadow.test
 *
 * The shadow run seen from the route that classifies: the response and the
 * audit row are the CLI's answer whatever the local model says, and nothing
 * waits for it. The probe and URL lookup are real; fetch and the DB are fakes.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';

let audited: Record<string, unknown>[] = [];

mock.module('../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async () => ({
      content: '{"intent":"create","reason":"本番の理由"}',
      tokensUsed: 0,
    }),
  }),
);
mock.module('../../config/database', () => ({
  prisma: {
    userSettings: { findFirst: async () => ({ ollamaUrl: 'http://fake-ollama.invalid' }) },
    assistantAction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        audited.push(data);
        return { id: audited.length };
      },
      findMany: async () => [],
    },
  },
  ensureDatabaseConnection: async () => {},
}));

const { assistantQueryRoutes } = await import('./assistant-query.routes');
const { waitForIntentShadows } = await import('../../services/assistant/shadow/intent-shadow');
const { setIntentShadowDir } =
  await import('../../services/assistant/shadow/intent-shadow-records');

const ENV_KEYS = [
  'RAPITAS_AUX_SHADOW_LOCAL',
  'RAPITAS_AUX_AI',
  'RAPITAS_ENABLE_LOCAL_LLM',
  'RAPITAS_TASK901_MAINTENANCE',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;

let dir = '';
let chatCalls = 0;
let releaseChat: () => void = () => {};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'intent-shadow-route-'));
  setIntentShadowDir(dir);
  audited = [];
  chatCalls = 0;
  process.env.RAPITAS_AUX_SHADOW_LOCAL = '1';
  process.env.RAPITAS_AUX_AI = 'cli';
  delete process.env.RAPITAS_ENABLE_LOCAL_LLM;
  delete process.env.RAPITAS_TASK901_MAINTENANCE;
  const gate = new Promise<void>((resolve) => (releaseChat = resolve));
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:0.5b' }] }));
    }
    chatCalls += 1;
    await gate;
    return new Response(JSON.stringify({ message: { content: '{"intent":"ask"}' } }));
  }) as typeof fetch;
});

afterEach(async () => {
  releaseChat();
  await waitForIntentShadows();
  globalThis.fetch = realFetch;
  setIntentShadowDir();
  await rm(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const call = async (path: string, body?: unknown) => {
  const res = await assistantQueryRoutes.handle(
    new Request(`http://localhost/assistant${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: res.status, json: await res.json() };
};

const route = () => call('/route', { text: 'ラピに影を付ける' });

describe('classifying with the shadow run on', () => {
  test('answers before the local model does, and keeps the CLI answer after', async () => {
    const { json } = await route();
    // The fake local call is still held here, so the response did not wait.
    expect(json).toEqual({ success: true, routed: true, intent: 'create', reason: '本番の理由' });

    releaseChat();
    await waitForIntentShadows();
    expect(chatCalls).toBe(1);
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({ capabilityId: 'assistant.route', status: 'executed' });
    expect(JSON.parse(String(audited[0].resultJson))).toEqual({
      intent: 'create',
      reason: '本番の理由',
    });

    const stats = await call('/shadow/intent');
    expect(stats.status).toBe(200);
    expect(stats.json).toMatchObject({
      success: true,
      enabled: true,
      denominator: 'compared',
      total: 1,
      compared: 1,
      skipped: 0,
    });
    expect(stats.json.byModel[0]).toMatchObject({
      model: 'qwen2.5:0.5b',
      matched: 0,
      agreementRate: 0,
    });
    // Reading the numbers writes nothing, not even an audit row.
    expect(audited).toHaveLength(1);
  });

  test('by default nothing local is called and nothing is recorded', async () => {
    delete process.env.RAPITAS_AUX_SHADOW_LOCAL;
    const { json } = await route();
    await waitForIntentShadows();
    expect(json.intent).toBe('create');
    expect(chatCalls).toBe(0);
    expect(await readdir(dir)).toEqual([]);
    expect((await call('/shadow/intent')).json).toMatchObject({ enabled: false, total: 0 });
  });

  test('a sentence the rules decide starts no shadow run', async () => {
    await call('/route', { text: '判断が必要なものは？' });
    await waitForIntentShadows();
    expect(chatCalls).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  });
});
