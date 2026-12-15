/**
 * intent-shadow.test
 *
 * The shadow call: off unless asked for, never longer than its limit, and every
 * way it can fail leaves exactly one skip record behind. The local server and
 * the database are fakes; nothing here reaches a real one.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let findSettings: () => Promise<unknown>;
mock.module('../../../config/database', () => ({
  prisma: { userSettings: { findFirst: () => findSettings() } },
  ensureDatabaseConnection: async () => {},
}));

const {
  INTENT_SHADOW_TIMEOUT_MS,
  isIntentShadowEnabled,
  setIntentShadowTimeout,
  startIntentShadow,
  waitForIntentShadows,
} = await import('./intent-shadow');
const { setIntentShadowDir } = await import('./intent-shadow-records');

const ENV_KEYS = [
  'RAPITAS_AUX_SHADOW_LOCAL',
  'RAPITAS_AUX_AI',
  'RAPITAS_ENABLE_LOCAL_LLM',
  'RAPITAS_TASK901_MAINTENANCE',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;

let dir = '';
let tags: string[] = [];
let tagsStatus = 200;
let chat: () => Promise<Response>;
let calls: { url: string; body?: Record<string, unknown> }[] = [];

const answer = (content: string) =>
  Promise.resolve(new Response(JSON.stringify({ message: { content } })));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'intent-shadow-'));
  setIntentShadowDir(dir);
  process.env.RAPITAS_AUX_SHADOW_LOCAL = '1';
  process.env.RAPITAS_AUX_AI = 'cli';
  delete process.env.RAPITAS_ENABLE_LOCAL_LLM;
  delete process.env.RAPITAS_TASK901_MAINTENANCE;
  findSettings = async () => ({ ollamaUrl: 'http://fake-ollama.invalid/' });
  tags = ['llama3', 'qwen2.5:0.5b'];
  tagsStatus = 200;
  chat = () => answer('{"intent":"ask","reason":"モデルの理由文"}');
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (url.endsWith('/api/tags')) {
      return new Response(JSON.stringify({ models: tags.map((name) => ({ name })) }), {
        status: tagsStatus,
      });
    }
    return chat();
  }) as typeof fetch;
});

afterEach(async () => {
  await waitForIntentShadows();
  globalThis.fetch = realFetch;
  setIntentShadowTimeout();
  setIntentShadowDir();
  await rm(dir, { recursive: true, force: true });
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const parse = (text: string) => {
  try {
    return JSON.parse(text) as { intent?: unknown };
  } catch {
    return null;
  }
};

const start = (over: Record<string, unknown> = {}) =>
  startIntentShadow({
    systemPrompt: 'system',
    userContent: '秘密の発話',
    primaryRaw: { intent: 'create' },
    primaryMs: 120,
    hasOpenTask: false,
    allowed: ['create', 'ask', 'consult'],
    parse,
    ...over,
  });

async function rawLog(): Promise<string> {
  const names = await readdir(dir);
  const texts = await Promise.all(names.map((n) => readFile(join(dir, n), 'utf8')));
  return texts.join('');
}

async function run(over: Record<string, unknown> = {}) {
  start(over);
  await waitForIntentShadows();
  return (await rawLog())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('enabling', () => {
  test.each([undefined, '0', 'true', ''])('is off for %p', async (value) => {
    if (value === undefined) delete process.env.RAPITAS_AUX_SHADOW_LOCAL;
    else process.env.RAPITAS_AUX_SHADOW_LOCAL = value;
    expect(isIntentShadowEnabled()).toBe(false);
    expect(await run()).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test('is on for exactly 1 and writes one record', async () => {
    expect(isIntentShadowEnabled()).toBe(true);
    const records = await run();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      status: 'compared',
      model: 'qwen2.5:0.5b',
      primaryLabel: 'create',
      shadowLabel: 'ask',
      primaryMs: 120,
    });
  });
});

describe('the cases that skip', () => {
  const never = () => new Promise<never>(() => {});
  const table: [string, () => void, string][] = [
    ['api mode', () => void (process.env.RAPITAS_AUX_AI = 'api'), 'baseline_not_cli'],
    ['local LLM on', () => void (process.env.RAPITAS_ENABLE_LOCAL_LLM = '1'), 'baseline_not_cli'],
    ['no ollamaUrl', () => void (findSettings = async () => ({})), 'unavailable'],
    ['tag listing fails', () => void (tagsStatus = 500), 'unavailable'],
    ['no models', () => void (tags = []), 'no_model'],
    ['only embedding models', () => void (tags = ['nomic-embed-text', 'bge-m3']), 'no_model'],
    ['the call never returns', () => void (chat = never), 'timeout'],
    ['the settings read never returns', () => void (findSettings = never), 'timeout'],
    ['HTTP 500', () => void (chat = async () => new Response('x', { status: 500 })), 'http_error'],
    ['empty content', () => void (chat = () => answer('')), 'unparseable'],
    ['prose', () => void (chat = () => answer('わかりません')), 'unparseable'],
    ['no intent', () => void (chat = () => answer('{"reason":"x"}')), 'unparseable'],
    ['a non-JSON body', () => void (chat = async () => new Response('<html>')), 'unparseable'],
    ['fetch throws', () => void (chat = () => Promise.reject(new Error('refused'))), 'error'],
  ];

  test.each(table)('%s', async (_name, arrange, reason) => {
    arrange();
    if (reason === 'timeout') setIntentShadowTimeout(30);
    const records = await run();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'skipped', reason, primaryLabel: 'create' });
    if (reason === 'baseline_not_cli') expect(calls).toHaveLength(0);
  });

  test('the limit is five seconds', () => {
    expect(INTENT_SHADOW_TIMEOUT_MS).toBe(5000);
  });

  test('an unwritable log does not escape', async () => {
    const file = join(dir, 'file');
    await writeFile(file, 'x');
    setIntentShadowDir(file);
    expect(() => start()).not.toThrow();
    await expect(waitForIntentShadows()).resolves.toBeUndefined();
  });

  test('overlapping runs write one record each, and a late reply adds none', async () => {
    let release: () => void = () => {};
    const late = new Promise<void>((resolve) => (release = resolve));
    chat = async () => {
      await late;
      return answer('{"intent":"ask"}');
    };
    setIntentShadowTimeout(30);
    start();
    start();
    await waitForIntentShadows();
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const lines = (await rawLog()).split('\n').filter(Boolean);
    expect(lines.map((l) => (JSON.parse(l) as { reason?: string }).reason)).toEqual([
      'timeout',
      'timeout',
    ]);
  });

  test('a primary answer without a label starts nothing', async () => {
    expect(await run({ primaryRaw: null })).toEqual([]);
    expect(await run({ primaryRaw: { intent: 3 } })).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('what is sent and what is kept', () => {
  test('sends the same prompt to /api/chat with the local-path options', async () => {
    await run();
    const sent = calls.find((c) => c.url === 'http://fake-ollama.invalid/api/chat');
    expect(sent?.body).toMatchObject({
      model: 'qwen2.5:0.5b',
      stream: false,
      keep_alive: '30m',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: '秘密の発話' },
      ],
      options: { temperature: 0, seed: 42, num_ctx: 4096, num_predict: 256 },
    });
  });

  test('without a qwen model, takes the first that can chat', async () => {
    tags = ['nomic-embed-text', 'llama3', 'gemma'];
    expect((await run())[0].model).toBe('llama3');
  });

  test('neither the utterance nor an invented intent reaches the log', async () => {
    chat = () => answer('{"intent":"launchRockets","reason":"モデルの理由文"}');
    const records = await run({ primaryRaw: { intent: 'madeUpByPrimary' } });
    expect(records[0]).toMatchObject({ primaryLabel: 'unknown', shadowLabel: 'unknown' });
    const log = await rawLog();
    for (const secret of ['秘密の発話', 'launchRockets', 'madeUpByPrimary', 'モデルの理由文']) {
      expect(log).not.toContain(secret);
    }
  });

  test('consult with no open task is unknown on both sides', async () => {
    chat = () => answer('{"intent":"consult"}');
    expect((await run({ primaryRaw: { intent: 'consult' } }))[0]).toMatchObject({
      primaryLabel: 'unknown',
      shadowLabel: 'unknown',
    });
  });
});
