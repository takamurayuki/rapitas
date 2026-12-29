/**
 * open-screen.test (task 2272)
 *
 * "〜を開いて" through the router's entry point: the model's answer is stubbed,
 * the database is a real SQLite one with workspace scoping applied, so what a
 * workspace can see is decided by the production scope and not by a fake.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../../workflow/jury-review-run.sqlite.test-helpers';
import { getOwnedModels } from '../../tenancy/owned-models';
import type { BaseClientLike } from '../../tenancy/workspace-extension';

let reply: string | Error = '{}';
let sent: { systemPrompt: string; content: string }[] = [];

mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: async (o: { systemPrompt?: string; messages: { content: string }[] }) => {
    sent.push({
      systemPrompt: o.systemPrompt ?? '',
      content: o.messages.map((m) => m.content).join('\n'),
    });
    if (reply instanceof Error) throw reply;
    return { content: reply, tokensUsed: 0 };
  },
}));

const { db, dispose } = installSqliteJuryHarness();
const { createWorkspaceExtension } = await import('../../tenancy/workspace-extension');
const scoped = db.$extends(
  createWorkspaceExtension(getOwnedModels(), db as unknown as BaseClientLike),
);
mock.module('../../../config/database', () => ({
  prisma: scoped,
  ensureDatabaseConnection: async () => {},
}));

const { runInWorkspace } = await import('../../tenancy/workspace-context');
const { routeIntent } = await import('../intent-router');

/** What the web client says it can draw. */
const CLIENT = ['status', 'reply', 'operate', 'note', 'open'];

let ws1 = 0;
let ws2 = 0;

const opens = (screen: unknown, id?: unknown) =>
  JSON.stringify({ intent: 'open', screen, id: id ?? null, reason: '開く依頼のため' });

const ask = (text = 'それを開いて') => routeIntent(text, false, CLIENT);

beforeAll(async () => {
  ws1 = (await db.workspace.create({ data: { name: 'one', slug: 'open-one' } })).id;
  ws2 = (await db.workspace.create({ data: { name: 'two', slug: 'open-two' } })).id;
});

afterAll(async () => {
  await dispose();
});

beforeEach(() => {
  // Bun loads .env: a developer's opt-in must not make this file call a real local model.
  delete process.env.RAPITAS_AUX_SHADOW_LOCAL;
  sent = [];
  reply = opens('notes');
});

// NOTE: first, while the database still holds no goal.
describe('ゴールが無いとき', () => {
  test('番号なしとゴール0件', async () => {
    reply = opens('goals');
    expect((await ask())?.open?.path).toBe('/goals');
    expect(sent[0].content).not.toContain('ゴール一覧');
    reply = opens('goal', null);
    expect(await ask()).toMatchObject({ intent: 'open', open: null });
  });
});

describe('開く先', () => {
  beforeAll(async () => {
    await db.project.create({ data: { id: 3, name: '応用情報', workspaceId: ws1 } });
    await db.project.create({ data: { id: 4, name: '二行の\nゴール', workspaceId: ws1 } });
    await db.project.create({ data: { id: 9, name: '他区画のゴール', workspaceId: ws2 } });
    await db.task.create({ data: { id: 2262, title: '直すタスク', workspaceId: ws1 } });
    await db.task.create({ data: { id: 2300, title: '他区画のタスク', workspaceId: ws2 } });
  });

  test('場面1 実在するゴールの詳しい画面を返す', async () => {
    reply = opens('goal', 3);
    const out = await ask('応用情報のゴールを開いて');
    expect(out).toMatchObject({
      intent: 'open',
      open: { screen: 'goal', path: '/goals/detail?id=3', name: '応用情報' },
    });
  });

  test('場面2 実在するタスクの詳しい画面を返す', async () => {
    reply = opens('task', 2262);
    const out = await ask('2262 を開いて');
    expect(out?.open).toEqual({
      screen: 'task',
      path: '/tasks/2262?showHeader=true',
      name: '直すタスク',
    });
  });

  test('場面3 番号なしでノートとゴール一覧を返す', async () => {
    reply = opens('notes');
    expect((await ask('ノートを開いて'))?.open).toEqual({ screen: 'notes', path: '/notes' });
    reply = opens('goals');
    expect((await ask('ゴールの一覧を開いて'))?.open).toEqual({ screen: 'goals', path: '/goals' });
  });

  test('場面4 実在しない番号は開かない', async () => {
    reply = opens('goal', 999);
    expect(await ask()).toMatchObject({ intent: 'open', open: null });
    reply = opens('task', 999);
    expect(await ask()).toMatchObject({ intent: 'open', open: null });
  });

  test('場面5 開く以外と未申告は開かない', async () => {
    reply = JSON.stringify({ intent: 'ask', reason: 'r' });
    const other = await ask('タスクを探して');
    expect(other?.intent).toBe('ask');
    expect(other?.open).toBeUndefined();

    sent = [];
    reply = opens('goal', 3);
    expect(await routeIntent('応用情報のゴールを開いて', false, ['status'])).toBeNull();
    expect(await routeIntent('応用情報のゴールを開いて', false)).toBeNull();
    expect(sent[0].systemPrompt).not.toContain('"open"');
    expect(sent[0].content).not.toContain('ゴール一覧');
  });

  test('正の安全な整数以外は開かない', async () => {
    for (const id of [0, -1, 1.5, '3', Number.MAX_SAFE_INTEGER + 2, true, [3]]) {
      reply = opens('goal', id);
      expect(await ask()).toMatchObject({ intent: 'open', open: null });
    }
  });

  test('候補外の種類は捨てる', async () => {
    reply = opens('settings', 3);
    expect(await ask()).toBeNull();
    reply = opens(undefined, 3);
    expect(await ask()).toBeNull();
    expect((await ask('CI のゴールを開いて'))?.intent).toBe('status');
  });

  test('他区画の番号は存在しない番号と同じ', async () => {
    await runInWorkspace(ws1, async () => {
      reply = opens('goal', 3);
      expect((await ask())?.open?.path).toBe('/goals/detail?id=3');
      reply = opens('task', 2262);
      expect((await ask())?.open?.path).toBe('/tasks/2262?showHeader=true');

      reply = opens('goal', 999);
      const missing = await ask();
      reply = opens('goal', 9);
      expect(await ask()).toEqual(missing);
      reply = opens('task', 2300);
      expect(await ask()).toEqual(missing);
    });
    // The list given to the model holds this workspace's goals, by number and name.
    expect(sent[0].content).toContain('3: 応用情報');
    expect(sent[0].content).not.toContain('他区画のゴール');
  });

  test('区画なしは全部見える', async () => {
    reply = opens('goal', 9);
    expect((await ask())?.open?.path).toBe('/goals/detail?id=9');
    reply = opens('task', 2300);
    expect((await ask())?.open?.path).toBe('/tasks/2300?showHeader=true');
    expect(sent[0].content).toContain('9: 他区画のゴール');
  });

  test('ゴール名の改行を潰す', async () => {
    reply = opens('goal', 4);
    expect((await ask())?.open?.name).toBe('二行の ゴール');
    expect(sent[0].content).toContain('4: 二行の ゴール');
  });

  test('規則の語を含む開く依頼は開く', async () => {
    reply = opens('goal', 3);
    for (const text of [
      'CI のゴールを開いて',
      '回答してほしいタスクを開いて',
      'アイデア整理のゴールを開いて',
      '起票しておいたゴールを開いて',
    ]) {
      expect((await ask(text))?.intent).toBe('open');
    }
  });

  test('開く依頼でなければ規則の結果', async () => {
    reply = JSON.stringify({ intent: 'unknown', reason: 'r' });
    expect((await ask('CI はどうなってる'))?.intent).toBe('status');
    reply = JSON.stringify({ intent: 'ask', reason: 'r' });
    expect((await ask('アイデアを整理して'))?.intent).toBe('ideaTidy');
    expect(sent.length).toBe(2);
  });

  test('モデル失敗時は規則の結果', async () => {
    reply = new Error('down');
    expect((await ask('CI はどうなってる'))?.intent).toBe('status');
    expect(await ask('なにか')).toBeNull();
    reply = 'たぶん開きたいのだと思います';
    expect((await ask('CI はどうなってる'))?.intent).toBe('status');
    expect(await ask('なにか')).toBeNull();
  });
});
