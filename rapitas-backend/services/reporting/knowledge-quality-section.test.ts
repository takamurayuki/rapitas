/**
 * knowledge-quality-section.test
 *
 * The daily report's knowledge-quality section, checked through the body of
 * the notification runDailyReport creates, plus the saved recall-eval value.
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';

type Where = Record<string, unknown>;
type Row = Record<string, unknown>;
const db = {
  entries: [] as Array<{ forgettingStage: string; validationStatus: string }>,
  candidates: [] as Row[],
  recon: [] as Array<{ triggerSource: string; predictionError: string; createdAt: Date }>,
  events: [] as Array<{ id: number; createdAt: Date; payload: string }>,
};
let reconFail = false;

/** Minimal where-evaluation over the fake entries: string or { not } per field. */
function matches(e: Row, where: Where): boolean {
  return Object.entries(where).every(([k, cond]) =>
    cond && typeof cond === 'object' && 'not' in cond
      ? e[k] !== (cond as { not: unknown }).not
      : e[k] === cond,
  );
}

const timelineCreate = mock((args: { data: Row }) => Promise.resolve({ id: 1, ...args.data }));
const taskFindMany = mock((_a: unknown) => Promise.resolve([] as unknown[]));
const empty = () => Promise.resolve([] as unknown[]);
mock.module('../../config/database', () => ({
  prisma: {
    notification: { findFirst: () => Promise.resolve(null), count: () => Promise.resolve(0) },
    task: { findMany: taskFindMany },
    gitHubPullRequest: { findMany: empty },
    decisionLog: { findMany: empty },
    themeAutoRun: { findMany: empty },
    workflowTransition: { findMany: empty },
    knowledgeEntry: {
      findMany: (a: { where: { sourceType?: unknown } }) =>
        Promise.resolve(typeof a.where.sourceType === 'object' ? db.candidates : []),
      count: (a: { where: Where }) =>
        Promise.resolve(db.entries.filter((e) => matches(e, a.where)).length),
    },
    knowledgeContradiction: { findMany: empty },
    knowledgeReconsolidation: {
      findMany: (a: { where: { triggerSource: { startsWith: string } } }) =>
        reconFail
          ? Promise.reject(new Error('db down'))
          : Promise.resolve(
              db.recon.filter((r) => r.triggerSource.startsWith(a.where.triggerSource.startsWith)),
            ),
    },
    timelineEvent: {
      findMany: empty,
      create: timelineCreate,
      findFirst: (a: { orderBy: Array<Record<string, 'asc' | 'desc'>> }) => {
        const sorted = [...db.events].sort((x, y) => {
          for (const o of a.orderBy) {
            const [k, dir] = Object.entries(o)[0];
            const d = Number((x as Row)[k]) - Number((y as Row)[k]);
            if (d !== 0) return dir === 'desc' ? -d : d;
          }
          return 0;
        });
        return Promise.resolve(sorted[0] ?? null);
      },
    },
  },
}));

const createNotificationMock = mock((p: Record<string, unknown>) =>
  Promise.resolve({ id: 1, ...p }),
);
mock.module('../communication/notification-service', () => ({
  createNotification: createNotificationMock,
}));
let auxMode: 'cli' | 'off' = 'off';
mock.module('../../utils/ai-client', () => ({
  getAuxAiMode: () => auxMode,
  callClaudeCli: () => Promise.resolve({ content: 'AI整形済みレポート' }),
  getApiKeyForProvider: () => Promise.resolve(null),
}));
let vectors = new Map<number, { embedding: number[]; model: string }>();
let embedDelayMs = 0;
const noop = () => undefined;
mock.module('../memory/rag/vector-index', () => ({
  openVectorIndex: noop,
  upsertEmbedding: noop,
  deleteEmbedding: noop,
  searchSimilar: () => [],
  getEmbeddingCount: () => 0,
  countEmbeddingsByModel: () => ({}),
  getEmbeddingModels: () => new Map(),
  getEmbeddingsByIds: () => {
    const until = Date.now() + embedDelayMs;
    while (Date.now() < until) {
      // Busy-wait: the real lookup is synchronous SQLite work.
    }
    return vectors;
  },
  closeVectorDb: noop,
}));

const { runDailyReport } = await import('./daily-report-service');
const { recordKnowledgeRecallEval } = await import('./knowledge-quality-section');
const { confidenceChangeText, isUnchangedOutcomeText } =
  await import('../memory/sleep/sleep-config');

const CANDIDATE = { workspaceId: 1, themeId: 1, title: 't', content: 'c', category: 'f' };
const evalPayload = (hitAt5: number, cases: number) =>
  JSON.stringify({ schemaVersion: 1, model: 'm', method: 'hybrid', hitAt5, mrr: 0.5, cases });

/** `pairs` clusters of two identical vectors each, orthogonal between pairs. */
function seedPairs(pairs: number): void {
  db.candidates = [];
  vectors = new Map();
  for (let p = 0; p < pairs; p++) {
    const embedding = Array.from({ length: pairs }, (_, i) => (i === p ? 1 : 0));
    for (const id of [p * 2 + 1, p * 2 + 2]) {
      db.candidates.push({ id, ...CANDIDATE });
      vectors.set(id, { embedding, model: 'm' });
    }
  }
}

function recon(cls: string, text: string): void {
  db.recon.push({
    triggerSource: `sleep:outcome:k1:t${db.recon.length + 1}:${cls}`,
    predictionError: `タスク #1 で担当の使用申告として使われ、その後の結果は「x」。${text}`,
    createdAt: new Date(),
  });
}

async function report(): Promise<{ body: string; sections: Record<string, unknown> }> {
  createNotificationMock.mockClear();
  expect(await runDailyReport()).toBe(1);
  const meta = (createNotificationMock.mock.calls[0]![0] as { metadata: Row }).metadata;
  return {
    body: meta.reportMarkdown as string,
    sections: meta.sections as Record<string, unknown>,
  };
}

beforeEach(() => {
  db.entries = [];
  db.recon = [];
  db.events = [];
  seedPairs(0);
  reconFail = false;
  embedDelayMs = 0;
  auxMode = 'off';
  delete process.env.RAPITAS_KB_QUALITY_CLUSTER_MAX_MS;
  timelineCreate.mockClear();
  taskFindMany.mockImplementation(() => Promise.resolve([]));
});

describe('knowledge-quality section in runDailyReport', () => {
  it('shows all five metrics in the body and in metadata.sections', async () => {
    db.entries = [
      { forgettingStage: 'active', validationStatus: 'pending' },
      { forgettingStage: 'active', validationStatus: 'validated' },
      { forgettingStage: 'active', validationStatus: 'pending' },
      { forgettingStage: 'dormant', validationStatus: 'stale' },
      { forgettingStage: 'archived', validationStatus: 'stale' },
    ];
    seedPairs(2);
    recon('completed', confidenceChangeText(0.5, 0.55, 0.05));
    recon('completed', confidenceChangeText(1, 1, 0.05));
    recon('bounced', confidenceChangeText(0.5, 0.45, -0.05));
    recon('recurred', confidenceChangeText(0.4, 0.3, -0.1));
    db.recon.push({
      triggerSource: 'sleep:miss-streak:k1',
      predictionError: 'x',
      createdAt: new Date(),
    });
    db.events = [
      {
        id: 1,
        createdAt: new Date(2026, 10, 29, 9),
        payload: evalPayload(0.64, 50),
      },
    ];
    const { body, sections } = await report();
    expect(body).toContain('## 知識の質');
    expect(body).toContain('| active の知識 | 3件 |');
    expect(body).toContain('| 似た知識の束 | 2束 |');
    // dormant stale counts, archived stale is out of both sides: 1 / 4.
    expect(body).toContain('| 古い印の割合（archived 以外） | 25.0%（1/4件） |');
    expect(body).toContain('上がった 1件、下がった 2件（変化なし 1件は含まない）');
    expect(body).toContain('hit@5 0.640（2026-11-29');
    expect(sections.knowledgeQuality).toMatchObject({ active: 3, clusters: 2 });
  });

  it('counts clusters without the nightly cap of 10', async () => {
    seedPairs(11);
    expect((await report()).body).toContain('| 似た知識の束 | 11束 |');
  });

  // Entry of findMergeClusters outside the nightly merge: knowledge-quality-section's count.
  it('counts only the clusters findMergeClusters yields for knowledge-quality-section', async () => {
    seedPairs(3);
    // One pair in another theme, and two lone entries that are seeds without a cluster.
    for (const c of db.candidates.slice(4)) c.themeId = 2;
    for (const id of [7, 8]) {
      db.candidates.push({ id, ...CANDIDATE });
      vectors.set(id, { embedding: id === 7 ? [1, 1, 0] : [0, 1, 1], model: 'm' });
    }
    expect((await report()).body).toContain('| 似た知識の束 | 3束 |');
  });

  it('shows 未計測 with no saved eval and 対象なし with an empty denominator', async () => {
    const { body } = await report();
    expect(body).toContain('| 想起の評価（1606） | 未計測 |');
    expect(body).toContain('| 古い印の割合（archived 以外） | 対象なし |');
    expect(body).toContain('上がった 0件、下がった 0件（変化なし 0件は含まない）');
  });

  it('reads the newest of two saved evals', async () => {
    db.events = [
      { id: 2, createdAt: new Date(2026, 10, 20, 9), payload: evalPayload(0.2, 3) },
      { id: 1, createdAt: new Date(2026, 10, 28, 9), payload: evalPayload(0.9, 3) },
    ];
    expect((await report()).body).toContain('hit@5 0.900（2026-11-28');
  });

  it('shows 計測できず past the cluster deadline and still ships the rest', async () => {
    process.env.RAPITAS_KB_QUALITY_CLUSTER_MAX_MS = '1';
    embedDelayMs = 5;
    seedPairs(3);
    db.entries = [{ forgettingStage: 'active', validationStatus: 'pending' }];
    const { body } = await report();
    expect(body).toContain('| 似た知識の束 | 計測できず |');
    expect(body).toContain('| active の知識 | 1件 |');
    expect(body).toContain('## タスクの分割');
  });

  it('marks only the failed lookup and a broken payload as 取得できませんでした', async () => {
    reconFail = true;
    db.events = [{ id: 1, createdAt: new Date(), payload: '{"schemaVersion":1}' }];
    db.entries = [{ forgettingStage: 'active', validationStatus: 'pending' }];
    const { body } = await report();
    expect(body).toContain('| 再固定（直近24時間） | 取得できませんでした |');
    expect(body).toContain('| 想起の評価（1606） | 取得できませんでした |');
    expect(body).toContain('| active の知識 | 1件 |');
  });

  it('keeps the section after the AI polish', async () => {
    auxMode = 'cli';
    taskFindMany.mockImplementation((a: unknown) => {
      const status = (a as { where: { status: unknown } }).where.status;
      return Promise.resolve(
        typeof status === 'object' && status !== null
          ? [{ id: 1, title: 'x', completedAt: new Date() }]
          : [],
      );
    });
    const { body } = await report();
    expect(body).toContain('AI整形済みレポート');
    expect(body).toContain('## 知識の質');
  });
});

describe('outcome change text', () => {
  it('tells unchanged rows from changed ones', () => {
    expect(isUnchangedOutcomeText(confidenceChangeText(1, 1, 0.05))).toBe(true);
    expect(isUnchangedOutcomeText(confidenceChangeText(0.1, 0.1, -0.05))).toBe(true);
    expect(isUnchangedOutcomeText(confidenceChangeText(0.5, 0.55, 0.05))).toBe(false);
    expect(confidenceChangeText(1, 1, 0.05)).toBe('確かさ 1 のまま（上限のため変化なし）');
  });
});

describe('recordKnowledgeRecallEval', () => {
  const row = (model: string, method: string, cases: number) => ({
    model,
    method,
    cases,
    skippedNoGold: 0,
    hitAt5: 0.5,
    mrr: 0.4,
  });

  it('appends the baseline hybrid row once', async () => {
    const res = await recordKnowledgeRecallEval(
      { results: [row('m', 'lexical', 4), row('m', 'hybrid', 4)], failedModels: [] },
      'm',
    );
    expect(res.recorded).toBe(true);
    expect(timelineCreate).toHaveBeenCalledTimes(1);
    const data = timelineCreate.mock.calls[0]![0].data;
    expect(data.eventType).toBe('knowledge_recall_eval');
    expect(JSON.parse(data.payload as string)).toEqual({
      schemaVersion: 1,
      model: 'm',
      method: 'hybrid',
      hitAt5: 0.5,
      mrr: 0.4,
      cases: 4,
    });
  });

  it('writes nothing without the baseline, with 0 cases or when the model failed', async () => {
    const runs = [
      { results: [row('other', 'hybrid', 4)], failedModels: [] },
      { results: [row('m', 'hybrid', 0)], failedModels: [] },
      { results: [row('m', 'hybrid', 4)], failedModels: [{ model: 'm', error: 'x' }] },
    ];
    for (const run of runs)
      expect((await recordKnowledgeRecallEval(run, 'm')).recorded).toBe(false);
    expect(timelineCreate).not.toHaveBeenCalled();
  });
});
