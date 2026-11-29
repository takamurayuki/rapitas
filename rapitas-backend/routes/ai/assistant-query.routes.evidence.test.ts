/**
 * assistant-query.routes.evidence.test
 *
 * 状況の説明にも過去の知識の根拠が付くこと（task 1606）: `/assistant/ask` の応答に evidence、
 * `/assistant/supervision` は先頭5タスクにだけ evidence を付け、残りの件数を返す。
 * 根拠の取得が失敗しても応答そのものは返る。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';

const VIEW = {
  status: 'ok',
  needsHuman: false,
  items: [
    { ref: 'K-12', title: 't', date: '2026-11-20', relevance: 0.72, stale: false, note: null },
  ],
};
const mockGather = mock(async (_t: Record<string, unknown>) => ({
  status: 'ok',
  units: [],
  needsHuman: false,
  text: 'K-12',
  belowFloor: 0,
  droppedByLimit: 0,
  droppedByChars: 0,
}));
mock.module('../../services/assistant/evidence', () => ({
  gatherDecisionEvidence: mockGather,
  answerQuestionWithEvidence: async () => ({}),
  // Pass status / needsHuman through so the test sees what the route forwards.
  toEvidenceView: (b: { status: string; needsHuman: boolean }) => ({
    ...VIEW,
    status: b.status,
    needsHuman: b.needsHuman,
  }),
  wrapEvidenceForPrompt: (t: string) => `<evidence>\n${t}\n</evidence>`,
  EVIDENCE_NONE_TEXT: '根拠なし',
  EVIDENCE_UNAVAILABLE_TEXT: '根拠の取得に失敗（根拠なしではない）',
  EVIDENCE_MAX_CHARS: { question: 6000, task_draft: 2000, status: 6000, coordination: 6000 },
  KNOWLEDGE_RECALL_LIMIT: 15,
  RELEVANCE_FLOOR: 0.2,
  RELEVANCE_WEIGHTS: { vector: 0.6, lexical: 0.3, facet: 0.1 },
  EVIDENCE_LIMITS: { knowledge: 5, decision: 5, task: 3, episode: 2 },
}));

const task = (id: number) => ({
  id,
  title: `タスク${id}`,
  status: 'blocked',
  themeId: 1,
  dueDate: null,
  updatedAt: new Date('2026-11-20T00:00:00Z'),
});
mock.module('../../services/assistant/supervision', () => ({
  MAX_SUPERVISION_ROWS: 10,
  STALLED_AFTER_DAYS: 2,
  SUPERVISION_CATEGORIES: ['blocked', 'stalled'],
  surveyBacklog: async () => ({
    total: 7,
    categories: [
      { category: 'blocked', label: 'ブロック中', total: 4, tasks: [1, 2, 3, 4].map(task) },
      { category: 'stalled', label: '停滞', total: 3, tasks: [4, 5, 6, 7].map(task) },
    ],
    checkedAt: new Date('2026-11-30T00:00:00Z'),
  }),
}));
mock.module('../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async () => ({
      content: JSON.stringify({ query: { status: ['blocked'] }, unclear: [] }),
      tokensUsed: 0,
    }),
  }),
);
mock.module('../../config/database', () => ({
  prisma: {
    theme: { findMany: async () => [{ id: 1, name: 'rapitas' }] },
    task: {
      count: async () => 1,
      findMany: async () => [{ id: 1, title: 'x', status: 'blocked' }],
    },
    assistantAction: { create: async () => ({ id: 1 }), findMany: async () => [] },
  },
  ensureDatabaseConnection: async () => {},
}));

const { assistantQueryRoutes } = await import('./assistant-query.routes');

beforeEach(() => {
  mockGather.mockClear();
});

async function call(path: string, init?: RequestInit) {
  const res = await assistantQueryRoutes.handle(new Request(`http://localhost${path}`, init));
  return { status: res.status, json: await res.json() };
}

describe('POST /assistant/ask の根拠', () => {
  test('応答に evidence が付き、状況の説明として集める', async () => {
    const { json } = await call('/assistant/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'ブロック中のタスクは何件？' }),
    });
    expect(json.evidence).toEqual(VIEW);
    expect(mockGather.mock.calls[0][0]).toMatchObject({
      kind: 'status',
      text: 'ブロック中のタスクは何件？',
    });
  });

  test('根拠の取得が失敗しても答えは返り、evidence は取得失敗になる', async () => {
    mockGather.mockImplementationOnce(async () => {
      throw new Error('down');
    });
    const { status, json } = await call('/assistant/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'ブロック中のタスクは何件？' }),
    });
    expect(status).toBe(200);
    expect(json.evidence.status).toBe('unavailable');
  });
});

describe('GET /assistant/supervision の根拠', () => {
  test('先頭5タスク（重複なし）にだけ evidence を付け、残りの件数を返す', async () => {
    const { json } = await call('/assistant/supervision');
    expect(Object.keys(json.evidence.byTask).map(Number)).toEqual([1, 2, 3, 4, 5]);
    expect(json.evidence.omitted).toBe(2);
    expect(mockGather).toHaveBeenCalledTimes(5);
    expect(mockGather.mock.calls[0][0]).toMatchObject({ kind: 'status', taskId: 1, themeId: 1 });
  });
});

describe('人への回付と取得不能を隠さない（task 1606 C6）', () => {
  test('/ask: 根拠が人の判断を要するとき evidence.needsHuman が true で届く', async () => {
    mockGather.mockImplementationOnce(async () => ({
      status: 'ok',
      units: [],
      needsHuman: true,
      text: 'K-1',
      belowFloor: 0,
      droppedByLimit: 0,
      droppedByChars: 0,
    }));
    const { json } = await call('/assistant/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'ブロック中のタスクは何件？' }),
    });
    expect(json.evidence.needsHuman).toBe(true);
    expect(json.total).toBe(1); // the DB count is still answered
  });

  test('/supervision: 一部のタスクで根拠を読めなくても、そのタスクだけ取得不能になる', async () => {
    let n = 0;
    mockGather.mockImplementation(async () => {
      n += 1;
      if (n === 2) throw new Error('down');
      return {
        status: 'ok',
        units: [],
        needsHuman: false,
        text: 'K-12',
        belowFloor: 0,
        droppedByLimit: 0,
        droppedByChars: 0,
      };
    });
    const { json } = await call('/assistant/supervision');
    expect(json.evidence.byTask[2].status).toBe('unavailable');
    expect(json.evidence.byTask[1].status).toBe('ok');
  });
});
