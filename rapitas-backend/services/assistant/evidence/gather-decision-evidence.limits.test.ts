/**
 * gather-decision-evidence.limits テスト（DB の代わりのデータを使う）
 *
 * 入口の上限と時点の扱いを確かめる。
 * CX2: 食い違いの行・相手の上限を超えたら判定せず人に回す。
 * CX3: 人に回す組が6番目でも、件数の上限より前に回付が決まる。
 * CX4: 保留の文も字数の上限に含める。
 * CX8: 食い違いの照会だけ失敗したら知識の出どころを失敗として扱う。
 * R2: RRF で16位でも重み付きの関連度が最も高ければ引く。
 * T1/T3: asOf 以後の記録・現在の構造の索引は使わない。
 * 記録: memory_recall_attempt の書き込みを待ち、失敗を返す。項目ごとに採否を残す。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { failingModel, fakeModel, kbRow, questionFixture } from './evidence.test-support';

type Row = Record<string, unknown>;
const db: Record<string, unknown> = {};
const mockHybrid = mock(async (_opts: Record<string, unknown>) => [] as Row[]);
const mockAppend = mock(async (_ev: Record<string, unknown>) => ({ id: 1 }));
const mockResolve = mock(() => ({ candidateIds: null, matchedTypes: new Map() }));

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
  resolveCandidates: mockResolve,
  writeFacets: () => {},
  indexedIdSet: () => new Set(),
}));

const { gatherDecisionEvidence } = await import('./gather-decision-evidence');
const { answerQuestionWithEvidence } = await import('./answer-question');
const { MAX_CONFLICT_PARTNERS, MAX_CONFLICT_ROWS } = await import('./evidence-conflict-fetch');

const Q = '自動実行の枠は進められるタスクにだけ使う';
const NOW = new Date('2026-11-30T00:00:00Z');
const at = (s: string) => new Date(`${s}T00:00:00Z`);
const chooser = mock(
  async (_input: { prompt: string }) =>
    '{"selections":[{"questionId":"Q1","selectedKey":"A","reason":"確認"}]}',
);
const answer = (asOf?: Date, excludeTransitionId?: number, questionMarkdown = questionFixture(Q)) =>
  answerQuestionWithEvidence({
    questionMarkdown,
    useKnowledge: true,
    now: NOW,
    asOf,
    excludeTransitionId,
    chooser,
  });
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

beforeEach(() => {
  mockHybrid.mockReset();
  mockAppend.mockReset().mockImplementation(async () => ({ id: 1 }));
  mockResolve.mockClear();
  chooser.mockClear();
});

describe('CX2: 食い違いの取得の上限', () => {
  test(`食い違いの行が ${MAX_CONFLICT_ROWS} 件を超えたら、判定せずに保留して人に回す`, async () => {
    const rows = Array.from({ length: MAX_CONFLICT_ROWS + 1 }, (_, i) =>
      contradiction(i + 1, 1, 1000 + i),
    );
    setDb({
      knowledgeEntry: fakeModel([kbRow(1), ...rows.map((r) => kbRow(r.entryBId as number))]),
      knowledgeContradiction: fakeModel(rows),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.units).toEqual([]);
    expect(b.withheld).toEqual(['K-1']);
    expect(b.needsHuman).toBe(true);
    expect((await answer()).outcome).toBe('escalate');
    expect(chooser).not.toHaveBeenCalled();
  });

  test(`相手が ${MAX_CONFLICT_PARTNERS} 件を超えたら、読めない相手として保留する`, async () => {
    const n = MAX_CONFLICT_PARTNERS + 1;
    const rows = Array.from({ length: n }, (_, i) => contradiction(i + 1, 1, 100 + i));
    setDb({
      knowledgeEntry: fakeModel([kbRow(1), ...rows.map((r) => kbRow(r.entryBId as number))]),
      knowledgeContradiction: fakeModel(rows),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.withheld).toEqual(['K-1']);
    expect(b.missing).toContain(`K-${100 + n - 1}`);
    expect(b.needsHuman).toBe(true);
    expect((await answer()).outcome).toBe('escalate');
    expect(chooser).not.toHaveBeenCalled();
  });
});

describe('CX3/CX4: 上限より前に回付を決め、保留の文も字数に含める', () => {
  test('人に回す組が知識の6番目でも needsHuman が消えない', async () => {
    const hits = [1, 2, 3, 4, 5, 6].map((id) => hit(id, 0.95 - id * 0.02));
    setDb({
      knowledgeEntry: fakeModel([
        ...hits.slice(0, 5).map((h) => kbRow(h.id as number)),
        kbRow(6, { validationStatus: 'validated' }),
        kbRow(9, { validationStatus: 'validated', content: Q }),
      ]),
      knowledgeContradiction: fakeModel([contradiction(5, 6, 9)]),
    });
    mockHybrid.mockImplementation(async () =>
      hits.map((h) => (h.id === 6 ? { ...h, validationStatus: 'validated' } : h)),
    );
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.units.some((u) => u.kind === 'group')).toBe(false); // the group was cut by the cap
    expect(b.needsHuman).toBe(true);
    expect((await answer()).outcome).toBe('escalate');
    expect(chooser).not.toHaveBeenCalled();
  });

  test('長い本文と保留の文を合わせても起票の上限 2,000 字に収まる', async () => {
    const long = 'あ'.repeat(1500);
    const hits = [1, 2, 3, 4].map((id) => ({ ...hit(id), content: long }));
    setDb({
      knowledgeEntry: fakeModel([
        ...hits.map((h) => kbRow(h.id as number, { content: long })),
        kbRow(7),
      ]),
      knowledgeContradiction: fakeModel([contradiction(5, 7, 77)]),
    });
    mockHybrid.mockImplementation(async () => [...hits, hit(7)]);
    const b = await gatherDecisionEvidence({ kind: 'task_draft', text: Q }, { now: NOW });
    expect(b.withheld).toEqual(['K-7']);
    expect(b.text.length).toBeLessThanOrEqual(2000);
    expect(b.text).toContain('使わなかった知識: K-7');
    const result = await answer();
    expect(result.evidence?.text.length).toBeLessThanOrEqual(6000);
    expect(result.outcome).toBe('escalate');
    expect(chooser).not.toHaveBeenCalled();
  });
});

describe('CX8: 食い違いの照会だけ失敗', () => {
  test('知識の出どころを失敗として扱い、知識を採用しない', async () => {
    setDb({
      knowledgeEntry: fakeModel([kbRow(1)]),
      knowledgeContradiction: failingModel(),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.failedSources).toEqual(['knowledge']);
    expect(b.text).not.toContain('K-1（');
    expect((await answer()).reason).toBe('evidence_unavailable');
    expect(chooser).not.toHaveBeenCalled();
  });
});

describe('R2: RRF の順位で切り落とさない', () => {
  test('16番目に返った知識でも、重み付きの関連度が最も高ければ先頭に引く', async () => {
    const hits = Array.from({ length: 16 }, (_, i) => hit(i + 1, i === 15 ? 0.99 : 0.7));
    setDb({ knowledgeEntry: fakeModel(hits.map((h) => kbRow(h.id as number))) });
    mockHybrid.mockImplementation(async (opts) => hits.slice(0, opts.limit as number));
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    const first = b.units[0];
    expect(first.kind === 'single' && first.item.ref).toBe('K-16');
  });
});

describe('T1/T3: 時点の打ち切り', () => {
  test('asOf 以後・同時刻の記録はどの出どころからも入らない', async () => {
    const asOf = at('2026-11-20');
    const LEAK = 'LEAK_FUTURE';
    setDb({
      knowledgeEntry: fakeModel([
        kbRow(1, { content: `${Q} ${LEAK}`, createdAt: at('2026-11-01'), updatedAt: asOf }),
      ]),
      decisionLog: fakeModel([
        {
          id: 3,
          decision: `${Q} ${LEAK}`,
          context: Q,
          rationale: null,
          actualOutcome: LEAK,
          calibration: 'correct',
          status: 'reviewed',
          themeId: null,
          taskId: null,
          createdAt: at('2026-11-01'),
          updatedAt: at('2026-11-25'),
        },
      ]),
      workflowTransition: fakeModel([
        { id: 90, taskId: 50, cause: 'question_resolved', createdAt: asOf, metadata: '{}' },
        {
          id: 91,
          taskId: 60,
          cause: 'verify_repair',
          createdAt: at('2026-11-10'),
          metadata: JSON.stringify({ reason: `${Q} 差し戻し` }),
        },
      ]),
      task: fakeModel([
        { id: 60, title: `${Q}の改修`, themeId: 1, status: 'done', workflowStatus: LEAK },
      ]),
      episodeMemory: fakeModel([
        { id: 7, phase: 'learn', content: `${Q}`, outcome: LEAK, createdAt: at('2026-11-05') },
      ]),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence(
      { kind: 'question', text: Q, asOf, excludeTransitionId: 90 },
      { now: NOW },
    );
    expect(b.text).not.toContain(LEAK);
    expect(b.text).not.toContain('A-90');
    expect(b.text).toContain('T-60（2026-11-10');
    expect(b.text).toContain('時点指定のため現在の状態は使わない');
    const result = await answer(asOf, 90, `${questionFixture(Q)}\n\n## 回答\n${LEAK}`);
    expect(result.outcome).toBe('answered');
    const prompt = chooser.mock.calls[0][0].prompt;
    expect(prompt).not.toContain(LEAK);
    expect(prompt).not.toContain('A-90');
    expect(prompt).toContain('T-60（2026-11-10');
  });

  test('asOf を指定したら現在の構造の索引を使わない（未来の facet で順位が変わらない）', async () => {
    setDb({ knowledgeEntry: fakeModel([kbRow(1)]) });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    await gatherDecisionEvidence(
      { kind: 'question', text: Q, themeId: 4, asOf: at('2026-11-20') },
      { now: NOW },
    );
    expect(mockResolve).not.toHaveBeenCalled();
    await gatherDecisionEvidence({ kind: 'question', text: Q, themeId: 4 }, { now: NOW });
    expect(mockResolve).toHaveBeenCalledTimes(1);
  });
});

describe('関連度の記録', () => {
  test('書き込みを待ち、失敗したら recorded=false を返す（根拠の作成は止めない）', async () => {
    setDb({ knowledgeEntry: fakeModel([kbRow(1)]) });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    mockAppend.mockImplementation(async () => {
      throw new Error('db locked');
    });
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.status).toBe('ok');
    expect(b.recorded).toBe(false);
  });

  test('食い違いの相手も関連度を計算して記録し、項目ごとに採否を残す', async () => {
    setDb({
      knowledgeEntry: fakeModel([
        kbRow(1, { updatedAt: at('2026-10-01') }),
        kbRow(2, { updatedAt: at('2026-11-10'), content: Q }),
      ]),
      knowledgeContradiction: fakeModel([contradiction(5, 1, 2)]),
    });
    mockHybrid.mockImplementation(async () => [hit(1)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.recorded).toBe(true);
    const items = (mockAppend.mock.calls[0][0].payload as Row).items as Row[];
    const partner = items.find((i) => i.ref === 'K-2')!;
    expect(partner.relevance as number).toBeGreaterThan(0);
    expect(partner.role).toBe('adopted');
    expect(items.find((i) => i.ref === 'K-1')!.role).toBe('rejected');
  });
});
