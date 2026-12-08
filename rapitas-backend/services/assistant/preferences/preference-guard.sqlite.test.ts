/**
 * preference-guard.sqlite.test
 *
 * Learned preferences stay out of automatic knowledge processing (pending sweep,
 * contradiction detection, consolidation, forgetting, nightly merge) and out of
 * every recall path. Real SQLite and the real modules; only the embedding model
 * and the LLM are stubbed.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeDb, db } from '../../supervision/answer-records/answer-record.fixture';

let vectorHits: { knowledgeEntryId: number; similarity: number }[] = [];
let llmCalls = 0;

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));
mock.module('../../../config/db-provider', () => ({
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => ({}),
}));
mock.module('../../memory/rag/embedding', () => ({
  LEGACY_EMBEDDING_MODEL: 'legacy',
  getConfiguredEmbeddingModel: () => 'test-model',
  getActiveEmbeddingModel: () => 'test-model',
  resetEmbeddingPipeline: () => {},
  isEmbeddingSubprocess: () => false,
  ensureEmbeddingReady: async () => 'test-model',
  generateEmbedding: async () => ({ embedding: [1], model: 'test-model' }),
  generateEmbeddings: async () => [],
}));
mock.module('../../memory/rag/vector-index', () => ({
  openVectorIndex: () => null,
  upsertEmbedding: () => {},
  deleteEmbedding: () => {},
  searchSimilar: () => vectorHits,
  getEmbeddingCount: () => 0,
  countEmbeddingsByModel: () => ({}),
  getEmbeddingModels: () => new Map(),
  getEmbeddingsByIds: () => new Map(),
  closeVectorDb: () => {},
}));
const llm = async () => {
  llmCalls++;
  return { content: 'タイトル: まとめ\n内容: まとめた文', tokensUsed: 0 };
};
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: llm,
  sendAIMessageStream: async () => new ReadableStream(),
}));

const { createPreferenceCandidate, confirmPreference } = await import('./preference-store');
const { revalidatePendingBacklog } = await import('../../memory/validation');
const { detectContradictions } = await import('../../memory/contradiction');
const { runConsolidation } = await import('../../memory/consolidation');
const { runForgettingSweep } = await import('../../memory/forgetting');
const { loadMergeCandidates } = await import('../../memory/sleep/sleep-config');
const { searchKnowledge } = await import('../../memory/rag/search');
const { searchKnowledgeHybrid } = await import('../../memory/recall/hybrid-search');
const { invalidateLexicalIndex } = await import('../../memory/recall/lexical-index');
const { findRelevantKnowledgeForAgent } =
  await import('../../agents/agent-knowledge-sharing-lookup');

const TEXTS = [
  'zebrapref レビューは小さい単位で受けたい',
  'zebrapref 夜は調べものだけにしたい',
  'zebrapref 締め切りは前日に置きたい',
];
const OLD = new Date('2026-01-01T00:00:00Z');

async function preference(content = TEXTS[0]): Promise<number> {
  const result = await createPreferenceCandidate({ content, sourceRefs: ['copilot_message:1'] });
  if (result.status !== 'created') throw new Error(`expected created, got ${result.status}`);
  return result.id;
}

async function ordinary(content: string, data: Record<string, unknown> = {}): Promise<number> {
  const created = await db.knowledgeEntry.create({
    data: {
      sourceType: 'user_learning',
      category: 'preference',
      title: content,
      content,
      contentHash: content,
      ...data,
    },
  });
  return created.id;
}

const row = (id: number) => db.knowledgeEntry.findUniqueOrThrow({ where: { id } });
const hit = (...ids: number[]) =>
  (vectorHits = ids.map((id) => ({ knowledgeEntryId: id, similarity: 0.9 })));

beforeEach(async () => {
  vectorHits = [];
  llmCalls = 0;
  await db.knowledgeContradiction.deleteMany();
  await db.knowledgeEntry.deleteMany();
  await db.timelineEvent.deleteMany();
  invalidateLexicalIndex();
});
afterAll(closeDb);

describe('automatic processing skips learned preferences', () => {
  test('pending preferences do not occupy the validation budget', async () => {
    const first = await preference(TEXTS[0]);
    const second = await preference(TEXTS[1]);
    const other = await ordinary('ordinary pending entry');
    const result = await revalidatePendingBacklog(1);
    expect(result).toMatchObject({ examined: 1, validated: 1 });
    expect((await row(other)).validationStatus).toBe('validated');
    expect((await row(first)).validationStatus).toBe('pending');
    expect((await row(second)).validationStatus).toBe('pending');
  });

  test('contradiction detection neither starts from nor touches a preference', async () => {
    const id = await preference();
    // Same text as the preference: without the guard this is a near-duplicate pair.
    const other = await ordinary(TEXTS[0], { decayScore: 1 });
    hit(other);
    expect(await detectContradictions(id)).toBe(0);
    expect((await row(other)).forgettingStage).toBe('active');
    hit(id);
    expect(await detectContradictions(other)).toBe(0);
    expect(await row(id)).toMatchObject({
      validationStatus: 'pending',
      forgettingStage: 'active',
    });
    expect(llmCalls).toBe(0);
    expect(await db.knowledgeContradiction.count()).toBe(0);
  });

  test('consolidation does not summarize preferences', async () => {
    for (const text of TEXTS) await preference(text);
    const result = await runConsolidation();
    expect(result).toMatchObject({ processed: 0, created: 0 });
    expect(await db.knowledgeEntry.count({ where: { sourceType: 'consolidated' } })).toBe(0);
    expect(llmCalls).toBe(0);
  });

  test('forgetting does not decay a preference', async () => {
    const id = await preference();
    await confirmPreference(id);
    await db.knowledgeEntry.update({ where: { id }, data: { lastDecayAt: OLD } });
    const other = await ordinary('ordinary entry', { lastDecayAt: OLD });
    await runForgettingSweep();
    expect(await row(id)).toMatchObject({ decayScore: 1, lastDecayAt: OLD });
    expect((await row(other)).decayScore).toBeLessThan(1);
  });

  test('the nightly merge does not see preferences', async () => {
    await preference();
    const other = await ordinary('ordinary entry');
    const candidates = await loadMergeCandidates(db, new Date());
    expect(candidates.map((c) => c.id)).toEqual([other]);
  });
});

describe('recall never returns a learned preference', () => {
  test('agent knowledge sharing', async () => {
    await preference();
    const other = await ordinary('zebrapref ordinary entry');
    const found = await findRelevantKnowledgeForAgent({
      title: 'zebrapref',
      themeId: null,
      description: null,
    });
    expect(found.map((e) => e.id)).toEqual([other]);
  });

  test('vector search', async () => {
    const id = await preference();
    const other = await ordinary('zebrapref ordinary entry');
    hit(id, other);
    const found = await searchKnowledge({ query: 'zebrapref' });
    expect(found.map((e) => e.id)).toEqual([other]);
  });

  test('hybrid search over the lexical channel', async () => {
    await preference();
    const other = await ordinary('zebrapref レビューの別の記録');
    const found = await searchKnowledgeHybrid({
      query: TEXTS[0],
      lexical: true,
      lexicalMinScore: 0.01,
    });
    expect(found.map((e) => e.id)).toEqual([other]);
  });
});
