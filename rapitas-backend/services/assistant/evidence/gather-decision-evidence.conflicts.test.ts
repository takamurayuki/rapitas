/**
 * gather-decision-evidence.conflicts テスト（DB の代わりのデータを使う）
 *
 * 受入条件3 を入口から確かめる: 食い違いの相手を読めない知識は単独で使わず保留と書く。
 * 同じ知識を共有する複数の食い違いでも、validated 同士の組があれば人に回す。
 * 教訓は自分の日付で表示し、比較は updatedAt で行う。担当どうしの調整（coordination）も受け付ける。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { fakeModel, kbRow, questionFixture } from './evidence.test-support';

type Row = Record<string, unknown>;
const db: Record<string, unknown> = {};
const mockHybrid = mock(async (_opts: Record<string, unknown>) => [] as Row[]);
const mockAppend = mock(async (_ev: Record<string, unknown>) => ({ id: 1 }));

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../../utils/ai-client', () => ({ sendAIMessage: async () => ({ content: '' }) }));
mock.module('../../memory/recall/hybrid-search', () => ({ searchKnowledgeHybrid: mockHybrid }));
mock.module('../../memory/timeline', () => ({ appendEvent: mockAppend }));
mock.module('../../memory/recall/facet-index', () => ({
  getFacetDb: () => ({}),
  openFacetDb: () => ({}),
  indexPendingFacets: async () => 0,
  resolveCandidates: () => ({ candidateIds: null, matchedTypes: new Map() }),
  writeFacets: () => {},
  indexedIdSet: () => new Set(),
}));

const { gatherDecisionEvidence, WITHHELD_PREFIX } = await import('./gather-decision-evidence');
const { answerQuestionWithEvidence } = await import('./answer-question');

const Q = '自動実行の枠は進められるタスクにだけ使う';
const NOW = new Date('2026-11-30T00:00:00Z');
const at = (s: string) => new Date(`${s}T00:00:00Z`);
const hit = (id: number, similarity = 0.9): Row => ({
  id,
  title: `知識${id}`,
  content: `${Q} 本文${id}`,
  category: 'procedure',
  confidence: 1,
  forgettingStage: 'active',
  similarity,
  tags: [],
  createdAt: at('2026-11-01'),
  taskId: null,
  validationStatus: 'pending',
  channel: 'vector',
  lexicalScore: null,
});
const contradiction = (id: number, a: number, b: number): Row => ({
  id,
  entryAId: a,
  entryBId: b,
  resolution: null,
  resolvedAt: null,
  needsReview: false,
  createdAt: at('2026-11-02'),
});

function setDb(over: Record<string, unknown>) {
  for (const k of Object.keys(db)) delete db[k];
  Object.assign(db, {
    knowledgeEntry: fakeModel([]),
    knowledgeReconsolidation: fakeModel([]),
    knowledgeContradiction: fakeModel([]),
    decisionLog: fakeModel([]),
    workflowTransition: fakeModel([]),
    workflowFileVersion: fakeModel([]),
    workflowFile: fakeModel([]),
    task: fakeModel([]),
    episodeMemory: fakeModel([]),
    ...over,
  });
}

const chooser = mock(
  async () => '{"selections":[{"questionId":"Q1","selectedKey":"A","reason":"確認"}]}',
);
const answer = (asOf?: Date) =>
  answerQuestionWithEvidence({
    questionMarkdown: questionFixture(Q),
    useKnowledge: true,
    now: NOW,
    asOf,
    chooser,
  });

beforeEach(() => {
  mockHybrid.mockReset();
  mockAppend.mockReset().mockImplementation(async () => ({ id: 1 }));
  chooser.mockClear();
});

test.each([
  [
    'F1 欠落と時点外',
    [kbRow(1), kbRow(2, { updatedAt: at('2026-11-22') })],
    [contradiction(5, 1, 2)],
    at('2026-11-20'),
  ],
  [
    'F2 共有端点と逆向き',
    [
      kbRow(1),
      kbRow(2, { validationStatus: 'validated' }),
      kbRow(3, { validationStatus: 'validated' }),
    ],
    [contradiction(5, 2, 1), contradiction(6, 3, 2)],
    undefined,
  ],
  [
    'CX5 最新側が下限未満',
    [kbRow(1), kbRow(2, { updatedAt: at('2026-11-18') })],
    [contradiction(5, 1, 2)],
    undefined,
  ],
  [
    'CX6 要確認と解決値が併存',
    [kbRow(1), kbRow(2, { content: Q, updatedAt: at('2026-11-26') })],
    [
      {
        ...contradiction(5, 1, 2),
        resolution: 'dismiss',
        resolvedAt: at('2026-11-25'),
        needsReview: true,
      },
    ],
    undefined,
  ],
  [
    'CX7 棄却側にも未解決辺',
    [kbRow(1), kbRow(2)],
    [
      contradiction(5, 1, 2),
      { ...contradiction(6, 1, 2), resolution: 'keep_a', resolvedAt: at('2026-11-25') },
    ],
    undefined,
  ],
] as const)('%s を実回答入口で人に回す', async (_name, rows, edges, asOf) => {
  setDb({ knowledgeEntry: fakeModel([...rows]), knowledgeContradiction: fakeModel([...edges]) });
  mockHybrid.mockResolvedValue([hit(1)]);
  const result = await answer(asOf);
  expect(result.outcome).toBe('escalate');
  expect(result.reason).toBe('needs_human');
  expect(chooser).not.toHaveBeenCalled();
});

test('矛盾の取得後に相手が取り消されたら再取得し、片側を使わない', async () => {
  const rows = [kbRow(1), kbRow(2, { content: Q, updatedAt: at('2026-11-18') })];
  const edges = [contradiction(5, 1, 2)];
  const graph = fakeModel(edges);
  let reads = 0;
  setDb({
    knowledgeEntry: fakeModel(rows),
    knowledgeContradiction: {
      findMany: async (...args: Parameters<typeof graph.findMany>) => {
        const result = await graph.findMany(...args);
        if (++reads === 3) rows[1].validationStatus = 'rejected';
        return result;
      },
    },
  });
  mockHybrid.mockResolvedValue([hit(1)]);
  const result = await answer();
  expect(mockHybrid).toHaveBeenCalledTimes(2);
  expect(result.evidence?.missing).toEqual(['K-2']);
  expect(result.outcome).toBe('escalate');
  expect(chooser).not.toHaveBeenCalled();
});

test('CX1 循環と重複辺があっても、判断に同じ知識を二重に載せない', async () => {
  const rows = [
    kbRow(1, { content: Q, updatedAt: at('2026-11-07') }),
    kbRow(2, { content: Q, updatedAt: at('2026-11-08') }),
    kbRow(3, { content: Q, updatedAt: at('2026-11-09') }),
  ];
  setDb({
    knowledgeEntry: fakeModel(rows),
    knowledgeContradiction: fakeModel([
      contradiction(5, 1, 2),
      contradiction(6, 2, 3),
      contradiction(7, 3, 1),
      contradiction(8, 2, 1),
    ]),
  });
  mockHybrid.mockResolvedValue([hit(1)]);
  const result = await answer();
  expect(result.outcome).toBe('answered');
  expect(chooser).toHaveBeenCalledTimes(1);
  expect(result.evidence?.units).toHaveLength(1);
  for (const id of [1, 2, 3]) {
    expect(result.decisionText.match(new RegExp(`K-${id}（`, 'g'))).toHaveLength(1);
  }
});

describe('食い違いの相手を読めない知識', () => {
  test('相手が rejected で読めないとき、知識を単独で使わず保留と書く', async () => {
    setDb({
      knowledgeEntry: fakeModel([kbRow(1), kbRow(2, { validationStatus: 'rejected' })]),
      knowledgeContradiction: fakeModel([contradiction(5, 1, 2)]),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.units).toEqual([]);
    expect(b.status).toBe('none');
    expect(b.withheld).toEqual(['K-1']);
    expect(b.text).toContain(`${WITHHELD_PREFIX}K-1`);
    expect(b.text).not.toContain('K-1（2026');
    // F1: a withheld group is not just left out, it goes to a person.
    expect(b.needsHuman).toBe(true);
    expect(b.missing).toEqual(['K-2']);
    expect(b.text).toContain('読めない相手: K-2');
  });

  test('相手が存在しないとき（削除済み）も同じく保留', async () => {
    setDb({
      knowledgeEntry: fakeModel([kbRow(1)]),
      knowledgeContradiction: fakeModel([contradiction(5, 1, 99)]),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.withheld).toEqual(['K-1']);
    expect(b.needsHuman).toBe(true);
  });
});

describe('同じ知識を共有する複数の食い違い', () => {
  test('A=pending、B/C=validated の A-B・B-C は1つのまとまりで人に回す', async () => {
    setDb({
      knowledgeEntry: fakeModel([
        kbRow(1, { updatedAt: at('2026-10-01') }),
        kbRow(2, { validationStatus: 'validated', updatedAt: at('2026-11-01') }),
        kbRow(3, { validationStatus: 'validated', updatedAt: at('2026-11-05') }),
      ]),
      knowledgeContradiction: fakeModel([contradiction(5, 1, 2), contradiction(6, 2, 3)]),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.needsHuman).toBe(true);
    for (const ref of ['K-1（', 'K-2（', 'K-3（']) expect(b.text).toContain(ref);
    expect(b.text).toContain('人の判断が必要');
  });
});

describe('教訓の日付と比較の時刻', () => {
  test('教訓は自分の日付で表示し、食い違いは updatedAt で比べる', async () => {
    setDb({
      knowledgeEntry: fakeModel([
        kbRow(1, {
          sourceType: 'supervisor_lesson',
          sourceRef: '監督の教訓 2026-11-28',
          updatedAt: at('2026-10-01'),
        }),
        kbRow(2, { updatedAt: at('2026-11-10'), content: `${Q} 新しい手順` }),
      ]),
      knowledgeContradiction: fakeModel([contradiction(5, 1, 2)]),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.text).toContain('K-1（2026-11-28');
    expect(b.text).toContain('新しい K-2 と食い違い・不採用');
  });
});

describe('担当どうしの調整', () => {
  test('coordination を受け付け、記録の decisionKind に残す', async () => {
    setDb({ knowledgeEntry: fakeModel([kbRow(1)]) });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'coordination', text: Q }, { now: NOW });
    expect(b.status).toBe('ok');
    expect((mockAppend.mock.calls[0][0].payload as Row).decisionKind).toBe('coordination');
  });
});

describe('食い違いの連鎖の上限', () => {
  test('上限の先まで続く連鎖は判定せず、まとまりごと保留にする', async () => {
    setDb({
      knowledgeEntry: fakeModel([1, 2, 3, 4, 5].map((id) => kbRow(id))),
      knowledgeContradiction: fakeModel([
        contradiction(5, 1, 2),
        contradiction(6, 2, 3),
        contradiction(7, 3, 4),
        contradiction(8, 4, 5),
      ]),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.units).toEqual([]);
    expect(b.withheld).toEqual(['K-1']);
  });

  test('上限の内側で閉じる連鎖は1つのまとまりとして判定する', async () => {
    setDb({
      knowledgeEntry: fakeModel(
        [1, 2, 3].map((id) =>
          kbRow(id, { updatedAt: at(`2026-11-0${id}`), content: `${Q} ${id}` }),
        ),
      ),
      knowledgeContradiction: fakeModel([contradiction(5, 1, 2), contradiction(6, 2, 3)]),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.withheld).toEqual([]);
    expect(b.text).toContain('新しい K-3 と食い違い・不採用');
  });
});
