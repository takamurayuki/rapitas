/**
 * gather-decision-evidence テスト（DB の代わりのデータを使う）
 *
 * 受入条件1: 知識・判断・回答の記録・似たタスクの差し戻しが番号と日付つきで引かれる。
 * 受入条件2: 0件なら「根拠なし」、全経路の失敗は取得失敗の文。
 * 受入条件3: 食い違いの相手も読み、組で示す。
 * 受入条件5: 上限だけ引き、下限未満は引かず、memory_recall_attempt に関連度を記録する。
 * 時点の打ち切り（asOf / excludeTransitionId）も確かめる。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { failingModel, fakeModel, kbRow } from './evidence.test-support';

type Row = Record<string, unknown>;
const db: Record<string, unknown> = {};
const mockHybrid = mock(async (_opts: Record<string, unknown>) => [] as Row[]);
const mockAppend = mock(async (_ev: Record<string, unknown>) => ({ id: 1 }));
const mockResolve = mock(
  (_s: unknown, _f: unknown, _ids: number[]) =>
    ({ candidateIds: null, matchedTypes: new Map() }) as {
      candidateIds: Set<number> | null;
      matchedTypes: Map<number, number>;
    },
);

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../memory/recall/hybrid-search', () => ({ searchKnowledgeHybrid: mockHybrid }));
mock.module('../../memory/timeline', () => ({ appendEvent: mockAppend }));
mock.module('../../../utils/ai-client', () => ({ sendAIMessage: async () => ({ content: '' }) }));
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

const Q = '自動実行の枠は進められるタスクにだけ使う';
const NOW = new Date('2026-11-30T00:00:00Z');
const at = (s: string) => new Date(`${s}T00:00:00Z`);

function hit(id: number, similarity: number, over: Row = {}): Row {
  return {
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
    ...over,
  };
}

function setDb(over: Record<string, unknown> = {}) {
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

function fullDb() {
  const pre = `# 質問\n${Q}か\n`;
  setDb({
    knowledgeEntry: fakeModel([kbRow(12, { updatedAt: at('2026-11-20') })]),
    decisionLog: fakeModel([
      {
        id: 3,
        decision: `${Q}と決めた`,
        context: Q,
        rationale: `${Q}ため`,
        actualOutcome: null,
        calibration: 'pending',
        status: 'open',
        updatedAt: at('2026-11-15'),
        themeId: null,
        taskId: null,
        createdAt: at('2026-11-15'),
      },
    ]),
    workflowTransition: fakeModel([
      {
        id: 90,
        taskId: 50,
        cause: 'question_resolved',
        createdAt: at('2026-11-18'),
        metadata: JSON.stringify({ selections: [{ questionId: 'Q1', selectedKey: 'A' }] }),
      },
      {
        id: 91,
        taskId: 60,
        cause: 'verify_repair',
        createdAt: at('2026-11-19'),
        metadata: JSON.stringify({ reason: `${Q}を守らず差し戻し` }),
      },
    ]),
    workflowFileVersion: fakeModel([
      { taskId: 50, fileType: 'question', content: pre, archivedAt: at('2026-11-18') },
    ]),
    workflowFile: fakeModel([
      { taskId: 50, fileType: 'question', content: `${pre}\n\n## 回答\n${Q}方針で進める` },
    ]),
    task: fakeModel([
      { id: 50, title: `${Q}の質問`, themeId: 1, status: 'done', workflowStatus: 'completed' },
      { id: 60, title: `${Q}の改修`, themeId: 1, status: 'done', workflowStatus: 'completed' },
    ]),
  });
}

beforeEach(() => {
  mockHybrid.mockReset().mockImplementation(async () => []);
  mockAppend.mockReset().mockImplementation(async () => ({ id: 1 }));
  mockResolve
    .mockReset()
    .mockImplementation(() => ({ candidateIds: null, matchedTypes: new Map() }));
  setDb();
});

describe('受入条件1: 関係する過去の知識が番号と日付つきで引かれる', () => {
  const questionMarkdown = [
    '# 質問',
    Q,
    '```json:options',
    JSON.stringify({
      kind: 'execution_continuation',
      questions: [
        {
          id: 'Q1',
          summary: Q,
          options: [
            { key: 'A', label: Q },
            { key: 'B', label: '保留' },
          ],
          recommended: 'A',
          recommendedReason: Q,
        },
      ],
    }),
    '```',
  ].join('\n');

  test('実回答の判断とモデル入力に K/D/A/T の番号・日付が入る', async () => {
    fullDb();
    mockHybrid.mockResolvedValue([hit(12, 0.9)]);
    const chooser = mock(
      async (_input: { prompt: string }) =>
        '{"selections":[{"questionId":"Q1","selectedKey":"A","reason":"確認"}]}',
    );
    const result = await answerQuestionWithEvidence({
      questionMarkdown,
      useKnowledge: true,
      taskId: 1606,
      now: NOW,
      chooser,
    });
    expect(result.outcome).toBe('answered');
    for (const ref of [
      'K-12（2026-11-20',
      'D-3（2026-11-15',
      'A-90（2026-11-18',
      'T-60（2026-11-19',
    ]) {
      expect(result.decisionText).toContain(ref);
      expect(chooser.mock.calls[0][0].prompt).toContain(ref);
    }
  });

  test('検索結果の返却直前に取り消された知識が判断に入らない', async () => {
    const row = kbRow(1);
    db.knowledgeEntry = fakeModel([row]);
    mockHybrid.mockImplementation(async () => {
      row.validationStatus = 'rejected';
      return [hit(1, 0.95)];
    });
    const result = await answerQuestionWithEvidence({
      questionMarkdown,
      useKnowledge: true,
      now: NOW,
      chooser: async () => '{"selections":[{"questionId":"Q1","selectedKey":"A","reason":"確認"}]}',
    });
    expect(result.decisionText).not.toContain('K-1');
  });

  test('過去時点では現在のタスク題名とテーマを根拠へ渡さない', async () => {
    fullDb();
    db.task = fakeModel([
      { id: 50, title: 'LEAK_CURRENT_ANSWER_TITLE', themeId: 1 },
      { id: 60, title: 'LEAK_CURRENT_BOUNCE_TITLE', themeId: 1 },
    ]);
    const evidence = await gatherDecisionEvidence(
      { kind: 'question', text: Q, themeId: 1, asOf: at('2026-11-20') },
      { now: NOW },
    );
    expect(evidence.text).toContain('T-60');
    expect(evidence.text).not.toContain('LEAK_CURRENT');
  });

  test('K-・D-・A-・T- が1件ずつ、YYYY-MM-DD の日付つきで出る', async () => {
    fullDb();
    mockHybrid.mockImplementation(async () => [hit(12, 0.9)]);
    const b = await gatherDecisionEvidence(
      { kind: 'question', text: Q, taskId: 1606 },
      { now: NOW },
    );
    expect(b.status).toBe('ok');
    expect(b.text).toContain('K-12（2026-11-20、関連度');
    expect(b.text).toContain('D-3（2026-11-15、関連度');
    expect(b.text).toContain('A-90（2026-11-18、関連度');
    expect(b.text).toContain('T-60（2026-11-19、関連度');
    expect(b.text).toContain('方針で進める');
  });
});

describe('受入条件2: 根拠なしと取得失敗', () => {
  test('下限に届く項目が0件なら「根拠なし」', async () => {
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.status).toBe('none');
    expect(b.text).toBe('根拠なし');
  });

  test('全ての出どころが失敗したら取得失敗の文（根拠なしではない）', async () => {
    setDb({
      knowledgeEntry: failingModel(),
      decisionLog: failingModel(),
      workflowTransition: failingModel(),
      episodeMemory: failingModel(),
    });
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.status).toBe('unavailable');
    expect(b.text).toBe('根拠の取得に失敗（根拠なしではない）');
  });

  test('一部だけ失敗しても残りで判断する', async () => {
    fullDb();
    db.episodeMemory = failingModel();
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.status).toBe('ok');
  });
});

describe('受入条件5: 関連度の上限・下限と記録', () => {
  test('20件返る検索から知識は5件だけ引き、関連度を memory_recall_attempt に1件記録する', async () => {
    const hits = Array.from({ length: 20 }, (_, i) => hit(i + 1, 0.95 - i * 0.01));
    setDb({ knowledgeEntry: fakeModel(hits.map((h) => kbRow(h.id as number))) });
    mockHybrid.mockImplementation(async () => hits);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q, taskId: 7 }, { now: NOW });
    const refs = b.units.map((u) => (u.kind === 'single' ? u.item.ref : ''));
    expect(refs).toEqual(['K-1', 'K-2', 'K-3', 'K-4', 'K-5']);
    expect(b.droppedByLimit).toBe(15);
    // NOTE: the pool is wider than the 5 kept so an RRF rank 16 can still win (R2).
    expect(mockHybrid.mock.calls[0][0].limit).toBe(60);
    expect('telemetry' in mockHybrid.mock.calls[0][0]).toBe(false);
    expect(mockAppend).toHaveBeenCalledTimes(1);
    const payload = mockAppend.mock.calls[0][0].payload as Row;
    expect(payload.source).toBe('rapi');
    expect(payload.decisionKind).toBe('question');
    const items = payload.items as Array<Row>;
    expect(items.map((i) => i.ref)).toEqual(refs);
    // similarity 0.95 → vecRel 0.888… → relevance 0.6×0.888… = 0.5333…
    expect(items[0].relevance as number).toBeCloseTo(0.6 * (0.4 / 0.45), 6);
    expect(items[0].vecRel as number).toBeCloseTo(0.4 / 0.45, 6);
  });

  test('関連度 0.1999 の知識は引かない', async () => {
    setDb({ knowledgeEntry: fakeModel([kbRow(1)]) });
    // similarity 0.6999 → vecRel 0.3331… → relevance 0.19987
    mockHybrid.mockImplementation(async () => [hit(1, 0.6999)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: 'x' }, { now: NOW });
    expect(b.status).toBe('none');
    expect(b.belowFloor).toBe(1);
  });

  test('構造の索引の候補集合を検索に渡し、一致した種類数が構造の成分になる', async () => {
    setDb({ knowledgeEntry: fakeModel([kbRow(1), kbRow(2)]) });
    mockResolve.mockImplementation(() => ({
      candidateIds: new Set([1]),
      matchedTypes: new Map([[1, 3]]),
    }));
    mockHybrid.mockImplementation(async () => [hit(1, 0.9)]);
    const b = await gatherDecisionEvidence(
      { kind: 'question', text: Q, themeId: 4, files: ['a/b/c.ts'], gate: 'verify' },
      { now: NOW },
    );
    expect([...(mockHybrid.mock.calls[0][0].candidateIds as Set<number>)]).toEqual([1]);
    const facets = mockResolve.mock.calls[0][1] as Array<Row>;
    expect(facets).toContainEqual({ type: 'theme', value: '4' });
    expect(facets).toContainEqual({ type: 'file', value: 'a/b/c.ts' });
    expect(facets).toContainEqual({ type: 'gate', value: 'verify' });
    expect(b.units[0].kind === 'single' && b.units[0].item.facetRel).toBe(1);
  });
});

describe('記録を止める指定（task 1793）', () => {
  const target = { kind: 'question' as const, text: Q };

  test('record: false は根拠を返すが memory_recall_attempt を書かない', async () => {
    fullDb();
    const bundle = await gatherDecisionEvidence(target, { now: NOW, record: false });
    expect(bundle.status).toBe('ok');
    expect(bundle.recorded).toBe(false);
    expect(mockAppend).not.toHaveBeenCalled();
  });

  test('回答の入口の recordEvidence: false も書かない', async () => {
    fullDb();
    const block = { questions: [{ id: 'Q1', summary: Q, options: [{ key: 'A', label: 'a' }] }] };
    const r = await answerQuestionWithEvidence({
      questionMarkdown: `${Q}\n\`\`\`json:options\n${JSON.stringify(block)}\n\`\`\``,
      useKnowledge: true,
      recordEvidence: false,
      chooser: async () => '{"selections":[{"questionId":"Q1","selectedKey":"A"}]}',
      lessonsReader: async () => ({ status: 'ok' as const, text: '教訓', headings: [] }),
      now: NOW,
    });
    expect(r.outcome).toBe('answered');
    expect(mockAppend).not.toHaveBeenCalled();
  });
});

describe('受入条件3: 食い違いの相手も読む', () => {
  test('相手の行を読み、組として両方を示し、新しいほうを採る', async () => {
    setDb({
      knowledgeEntry: fakeModel([
        kbRow(1, { updatedAt: at('2026-10-01') }),
        kbRow(2, { updatedAt: at('2026-11-25'), title: '新しい知識', content: `${Q} 新しい本文` }),
      ]),
      knowledgeContradiction: fakeModel([
        {
          id: 5,
          entryAId: 2,
          entryBId: 1,
          resolution: null,
          resolvedAt: null,
          needsReview: true,
          createdAt: at('2026-11-26'),
        },
      ]),
    });
    mockHybrid.mockImplementation(async () => [hit(1, 0.9)]);
    const b = await gatherDecisionEvidence({ kind: 'question', text: Q }, { now: NOW });
    expect(b.text).toContain('K-1（2026-10-01');
    expect(b.text).toContain('K-2（2026-11-25');
    expect(b.text).toContain('新しい K-2 と食い違い・不採用');
    expect(b.needsHuman).toBe(false);
  });
});

describe('時点の打ち切り', () => {
  test('対象の回答・asOf 以後の判断と知識と遷移・asOf 以後に再統合された知識は出ない', async () => {
    fullDb();
    const asOf = at('2026-11-18');
    db.knowledgeEntry = fakeModel([
      kbRow(12, { createdAt: at('2026-11-01'), updatedAt: at('2026-11-20') }),
      kbRow(13, { createdAt: at('2026-11-25') }),
      kbRow(14, { createdAt: at('2026-11-01') }),
    ]);
    db.knowledgeReconsolidation = fakeModel([{ entryId: 14, createdAt: at('2026-11-19') }]);
    mockHybrid.mockImplementation(async () => [hit(12, 0.9), hit(13, 0.9), hit(14, 0.9)]);
    const b = await gatherDecisionEvidence(
      { kind: 'question', text: Q, taskId: 50, asOf, excludeTransitionId: 90 },
      { now: NOW },
    );
    const scope = mockHybrid.mock.calls[0][0].candidateIds as Set<number>;
    // K-12 was updated after asOf (its body is newer), K-13 created after it, K-14 rewritten (T2).
    expect([...scope].sort()).toEqual([]);
    expect(b.text).not.toContain('A-90');
    expect(b.text).not.toContain('T-60'); // bounce on 11-19 is after asOf
    expect(b.text).toContain('D-3（2026-11-15'); // decided before asOf
    expect(b.text).not.toContain('K-13');
  });

  test('asOf より前の判断は残り、asOf 以後に更新された知識（本文が新しい）は使わない', async () => {
    fullDb();
    mockHybrid.mockImplementation(async () => [hit(12, 0.9)]);
    const b = await gatherDecisionEvidence(
      { kind: 'question', text: Q, asOf: at('2026-11-16'), excludeTransitionId: 90 },
      { now: NOW },
    );
    expect(b.text).toContain('D-3（2026-11-15');
    expect(b.text).not.toContain('K-12');
    expect(b.text).not.toContain('T-60'); // bounce on 11-19 is after asOf
    expect(b.text).not.toContain('A-90');
  });
});
