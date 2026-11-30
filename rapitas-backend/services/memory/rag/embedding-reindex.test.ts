/** 代替モデルで生成し、一時 SQLite を使って切替と巻き戻しを確認する。 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { EVAL_EMBEDDING_MODELS } from './embedding-multi';

const [baseline, e5, multilingual] = EVAL_EMBEDDING_MODELS;
const seen: Array<{ model: string; text: string }> = [];
const row = { id: 1606, title: '運用の教訓', content: '日本語の根拠', validationStatus: 'pending' };
const noop = { info() {}, debug() {}, warn() {}, error() {} };

mock.module('@xenova/transformers', () => ({
  env: { backends: { onnx: { wasm: {} } } },
  pipeline: async (_task: string, model: string) => (text: string) => {
    seen.push({ model, text });
    return { data: new Float32Array(model === baseline ? [1, 0] : [1, 0, 0]) };
  },
}));
mock.module('../../../config/logger', () => ({ createLogger: () => noop }));
mock.module('../../../config/database', () => ({
  prisma: {
    knowledgeEntry: {
      count: async () => 1,
      findMany: async ({ where }: { where: { id?: { gt: number } } }) =>
        row.id > (where.id?.gt ?? 0) ? [{ ...row }] : [],
      findFirst: async () => ({ ...row }),
    },
  },
}));
mock.module('../timeline', () => ({ appendEvent: async () => ({ id: 1 }) }));

const { resetEmbeddingPipeline } = await import('./embedding');
const { closeVectorDb, getEmbeddingModels, openVectorIndex } = await import('./vector-index');
const { vectorSearch } = await import('./search');
const { runReindexBatch } = await import('./reindex/reindex-batch');

const originalModel = process.env.RAPITAS_EMBEDDING_MODEL;
beforeEach(() => {
  seen.length = 0;
  openVectorIndex(':memory:');
});
afterEach(() => {
  closeVectorDb();
  resetEmbeddingPipeline();
  if (originalModel === undefined) delete process.env.RAPITAS_EMBEDDING_MODEL;
  else process.env.RAPITAS_EMBEDDING_MODEL = originalModel;
});

test('三つのモデルで再索引と検索を通し、旧モデルに巻き戻せる', async () => {
  for (const model of [baseline, e5, multilingual, baseline]) {
    process.env.RAPITAS_EMBEDDING_MODEL = model;
    resetEmbeddingPipeline();
    expect(await vectorSearch({ query: '日本語' })).toEqual([]);
    expect((await runReindexBatch({ pauseMs: 0 })).reembedded).toBe(1);
    expect(getEmbeddingModels([row.id]).get(row.id)).toBe(model);
    expect((await vectorSearch({ query: '日本語' }))[0]?.knowledgeEntryId).toBe(row.id);
    expect((await runReindexBatch({ pauseMs: 0 })).reembedded).toBe(0);
  }
  expect(seen.filter((call) => call.model === e5).map((call) => call.text)).toEqual([
    'query: 日本語',
    'passage: 運用の教訓\n日本語の根拠',
    'query: 日本語',
  ]);
});
