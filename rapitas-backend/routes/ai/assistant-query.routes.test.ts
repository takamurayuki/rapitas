/**
 * assistant-query.routes.test
 *
 * What ラピ can tell you. The property worth protecting is that she reports
 * what the database said: the model's answer is a *query*, so a misreading
 * produces the wrong question rather than a confident wrong number.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';

/** What the stand-in model answers. */
let modelReply: string | Error = JSON.stringify({
  themeId: 1,
  statuses: ['blocked'],
  updatedWithinDays: null,
  updatedBeforeDays: null,
  titleContains: null,
  order: 'newest',
  unclear: [],
});

/** What the stand-in database reports. */
let taskCount = 7;
let taskRows: unknown[] = [{ id: 1, title: 'ブロック中のタスク', status: 'blocked' }];
/** The instructions the model was given, one per call. */
let sentPrompts: (string | undefined)[] = [];
/** Audit rows written. */
let audited: Record<string, unknown>[] = [];

// NOTE: The full stub, not just sendAIMessage — mock.module replaces the whole module
// process-wide, and a one-export stub broke every other importer (#1286).
mock.module('../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async (options: { systemPrompt?: string }) => {
      sentPrompts.push(options.systemPrompt);
      if (modelReply instanceof Error) throw modelReply;
      return { content: modelReply, tokensUsed: 0 };
    },
  }),
);

mock.module('../../config/database', () => ({
  prisma: {
    theme: { findMany: async () => [{ id: 1, name: 'rapitas' }] },
    task: { count: async () => taskCount, findMany: async () => taskRows },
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

/** Task 1537: what the decision inbox returns (an Error = the read failed). */
const FOUR_KINDS = {
  items: [
    {
      taskId: 11,
      kind: 'protectedPathPr',
      summary: '.husky/pre-commit',
      recommended: '',
      recommendedReason: '',
    },
    {
      taskId: 12,
      kind: 'specDecision',
      summary: 'Q1 閾値を変えるか',
      recommended: 'A',
      recommendedReason: 'plan.md の通り',
    },
    {
      taskId: 13,
      kind: 'securitySpec',
      summary: '[Security] token',
      recommended: '',
      recommendedReason: '',
    },
    {
      taskId: 14,
      kind: 'budgetHalt',
      summary: '費用の上限で停止',
      recommended: '',
      recommendedReason: '',
    },
  ],
  counts: { protectedPathPr: 1, specDecision: 1, securitySpec: 1, budgetHalt: 1 },
};
let decisionList: typeof FOUR_KINDS | Error = FOUR_KINDS;
// NOTE: every runtime export mirrored — bun's mock.module replaces the whole module.
mock.module('../../services/supervision/decision-inbox-service', () => ({
  ghPrStateFetcher: async () => ({}),
  getDecisionList: async () => {
    if (decisionList instanceof Error) throw decisionList;
    return decisionList;
  },
  runDecisionInboxSync: async () => undefined,
  syncDecisionInbox: async () => undefined,
  requestDecisionInboxReconcile: () => undefined,
  requestDecisionInboxReconcileOn: () => undefined,
  listInboxHeldTaskIds: async () => [],
  startDecisionInboxScheduler: () => undefined,
  stopDecisionInboxScheduler: () => undefined,
}));

const { assistantQueryRoutes } = await import('./assistant-query.routes');
const { SYSTEM_PROMPT } = await import('../../services/assistant/intent-router-prompt');

const ask = async (text: string) => {
  const res = await assistantQueryRoutes.handle(
    new Request('http://localhost/assistant/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    }),
  );
  return { status: res.status, json: await res.json().catch(() => null) };
};

beforeEach(() => {
  // Bun loads .env: a developer's opt-in must not make this file call a real local model.
  delete process.env.RAPITAS_AUX_SHADOW_LOCAL;
  audited = [];
  sentPrompts = [];
  taskCount = 7;
  taskRows = [{ id: 1, title: 'ブロック中のタスク', status: 'blocked' }];
  modelReply = JSON.stringify({
    themeId: 1,
    statuses: ['blocked'],
    updatedWithinDays: null,
    updatedBeforeDays: null,
    titleContains: null,
    order: 'newest',
    unclear: [],
  });
});

describe('POST /assistant/ask', () => {
  test('answers with the count the database gave, not one the model made up', async () => {
    const { status, json } = await ask('rapitas でブロックされているタスクは？');
    expect(status).toBe(200);
    expect(json.total).toBe(7);
  });

  // The query travels with the answer: a misread question is only visible if
  // you can see what it was taken to mean.
  test('shows what the question was taken to mean', async () => {
    const { json } = await ask('rapitas でブロックされているタスクは？');
    expect(json.query).toMatchObject({ themeId: 1, statuses: ['blocked'] });
  });

  test('says so when the model cannot be reached, rather than answering zero', async () => {
    modelReply = new Error('補助AI機能は無効化されています (RAPITAS_AUX_AI=off)。');
    const { json } = await ask('なにか');
    expect(json.available).toBe(false);
    expect(json.total).toBeUndefined();
  });

  test('records the question and the count it answered with', async () => {
    await ask('ブロック中は？');
    const row = audited.find((a) => a.capabilityId === 'task.query');
    expect(row).toMatchObject({ status: 'executed' });
    expect(JSON.parse(String(row?.resultJson)).total).toBe(7);
  });

  test('records a question it could not read as a failure', async () => {
    modelReply = 'わかりません';
    await ask('なにか');
    expect(audited[0]).toMatchObject({ capabilityId: 'task.query', status: 'failed' });
  });

  test('rejects an empty question', async () => {
    const res = await assistantQueryRoutes.handle(
      new Request('http://localhost/assistant/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '' }),
      }),
    );
    expect(res.status).not.toBe(200);
  });
});

describe('GET /assistant/capabilities', () => {
  test('reports what ラピ is allowed to do', async () => {
    const res = await assistantQueryRoutes.handle(
      new Request('http://localhost/assistant/capabilities'),
    );
    const json = await res.json();
    const ids = json.capabilities.map((c: { id: string }) => c.id);
    expect(ids).toContain('task.draft');
    expect(ids).toContain('task.create');
  });

  // The surface is meant to be inspectable, not just enforced.
  test('says of each whether it writes and whether it needs confirming', async () => {
    const res = await assistantQueryRoutes.handle(
      new Request('http://localhost/assistant/capabilities'),
    );
    const json = await res.json();
    for (const capability of json.capabilities) {
      expect(typeof capability.writes).toBe('boolean');
      expect(typeof capability.requiresConfirmation).toBe('boolean');
      expect(typeof capability.undo).toBe('string');
    }
  });
});

// Task 1537: 「判断が必要なものは？」 → watch → GET /assistant/supervision carries the inbox.
describe('the decision inbox through ラピ', () => {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await assistantQueryRoutes.handle(
      new Request(`http://localhost/assistant${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return { status: res.status, json: await res.json() };
  };

  test('POST /route sends the inbox question to watch', async () => {
    modelReply = JSON.stringify({ intent: 'create', reason: 'x' });
    const { json } = await call('POST', '/route', { text: '判断が必要なものは？' });
    expect(json).toMatchObject({ success: true, routed: true, intent: 'watch' });
  });

  test('GET /supervision returns the four kinds as decisions beside the survey', async () => {
    decisionList = FOUR_KINDS;
    const { status, json } = await call('GET', '/supervision');
    expect(status).toBe(200);
    expect(json.decisions).toEqual(FOUR_KINDS);
    expect(json.categories).toBeDefined();
    expect(audited.some((a) => a.capabilityId === 'task.supervise')).toBe(true);
  });

  test('an inbox read failure is decisions: null, and the survey and audit still come back', async () => {
    decisionList = new Error('gh down');
    const { status, json } = await call('GET', '/supervision');
    expect(status).toBe(200);
    expect(json.decisions).toBeNull();
    expect(json.categories).toBeDefined();
    expect(audited.some((a) => a.capabilityId === 'task.supervise')).toBe(true);
    decisionList = FOUR_KINDS;
  });
});

// Task 1604: the web says which rule-only cards it can draw; a client that
// does not say (mobile) keeps the routing it had.
describe('POST /assistant/route with acceptsIntents', () => {
  const route = async (body: Record<string, unknown>) => {
    const res = await assistantQueryRoutes.handle(
      new Request('http://localhost/assistant/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
    return (await res.json()) as Record<string, unknown>;
  };

  test('a status question goes to status for a client that accepts it', async () => {
    modelReply = JSON.stringify({ intent: 'watch', reason: 'model' });
    const json = await route({
      text: 'いま何が動いている？',
      acceptsIntents: ['status', 'reply', 'operate'],
    });
    expect(json).toMatchObject({ routed: true, intent: 'status' });
  });

  test('without acceptsIntents the model decides as before', async () => {
    modelReply = JSON.stringify({ intent: 'watch', reason: 'model' });
    const json = await route({ text: 'いま何が動いている？' });
    expect(json).toMatchObject({ routed: true, intent: 'watch' });
    // The instructions reach the model whole, with nothing added for another client.
    expect(sentPrompts).toEqual([SYSTEM_PROMPT]);
    expect(sentPrompts[0]).toStartWith(
      'あなたは rapitas というタスク管理アプリのアシスタント「ラピ」です。',
    );
    expect(sentPrompts[0]).toContain('"ideaTidy" | "unknown", "reason": string }');
  });
});

describe('POST /assistant/route with a screen to open', () => {
  test('open を申告した要求に開く先が返る', async () => {
    modelReply = JSON.stringify({ intent: 'open', screen: 'notes', id: null, reason: 'r' });
    const res = await assistantQueryRoutes.handle(
      new Request('http://localhost/assistant/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'ノートを開いて', acceptsIntents: ['open'] }),
      }),
    );
    expect(await res.json()).toMatchObject({
      routed: true,
      intent: 'open',
      open: { screen: 'notes', path: '/notes' },
    });
    // The shared instructions stay, and the destination is offered after them.
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toStartWith(SYSTEM_PROMPT);
    expect(sentPrompts[0]).toContain('"intent": "open"');
  });
});
