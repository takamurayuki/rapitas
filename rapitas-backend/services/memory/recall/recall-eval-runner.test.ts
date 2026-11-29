/**
 * recall-eval-runner テスト（代わりのデータとモデルを使う）
 *
 * 評価の実経路（質問の収集 → コーパス → モデルの生成 → 埋め込みの保存 → 検索 → 集計 → 切り替え判定）を通す。
 * M1: 3モデルの生成関数が呼ばれ、用途（query / passage）が渡る。
 * E3: 1モデルが失敗したら比較は未完了で、切り替えない。
 * キャッシュ: 同じ本文の埋め込みは2回目に作り直さない。全モデル・全方式で同じ質問を使う。
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/database', () => ({ prisma: {} }));
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

const { runRecallEval, createMemoryEvalCache } = await import('./recall-eval-runner');
const { EVAL_BIAS_NOTE } = await import('./recall-eval-scoring');

const MODELS = ['m-base', 'm-e5', 'm-multi'];
const docs = [
  { id: 1, title: '自動実行の枠', content: '進められるタスクにだけ枠を使う' },
  { id: 2, title: '日本語の回答', content: 'curl の日本語はファイルから送る' },
  { id: 3, title: '除外と停止', content: '除外は進行中の作業を止めない' },
];
const files = [
  { taskId: 10, content: '# 質問\n枠をどう使うか\n使用知識 K-1\n' },
  { taskId: 11, content: '# 質問\n日本語の回答の送り方\n使用知識 K-2\n' },
  { taskId: 12, content: '# 質問\n正解のない質問' },
];

/** Deterministic embedder: one dimension per document keyword. */
function fakeEmbedder(
  calls: Array<{ model: string; text: string; purpose: string }>,
  model: string,
) {
  const keys = ['枠', '日本語', '除外'];
  return async (text: string, purpose: 'query' | 'passage') => {
    calls.push({ model, text, purpose });
    return keys.map((k) => (text.includes(k) ? 1 : 0.01));
  };
}

function deps(over: Record<string, unknown> = {}) {
  const calls: Array<{ model: string; text: string; purpose: string }> = [];
  const created: string[] = [];
  return {
    calls,
    created,
    deps: {
      files,
      themeOf: () => null,
      allIds: [1, 2, 3],
      loadRows: async (ids: number[]) => docs.filter((d) => ids.includes(d.id)),
      createEmbedder: async (model: string) => {
        created.push(model);
        return fakeEmbedder(calls, model);
      },
      cache: createMemoryEvalCache(),
      resolveFacetCandidates: () => null,
      models: MODELS,
      baseline: 'm-base',
      maxQuestions: 10,
      extra: 10,
      ...over,
    },
  };
}

describe('runRecallEval', () => {
  test('3モデル×引き方を同じ質問で比べ、正解なしの件数と偏りの注記を出す', async () => {
    const h = deps();
    const r = await runRecallEval(h.deps);
    expect(h.created).toEqual(MODELS);
    expect(r.questions).toBe(2);
    expect(r.noGold).toBe(1);
    expect(r.note).toBe(EVAL_BIAS_NOTE);
    const methods = r.results.map((x) => `${x.model}/${x.method}`);
    expect(methods).toContain('-/lexical');
    for (const m of MODELS)
      for (const k of ['vector', 'hybrid', 'hybrid+facet']) expect(methods).toContain(`${m}/${k}`);
    expect(new Set(r.results.map((x) => x.cases))).toEqual(new Set([2]));
    // the fake vectors rank the gold first for both questions
    expect(r.results.find((x) => x.model === 'm-e5' && x.method === 'vector')!.hitAt5).toBe(1);
    expect(r.comparisonComplete).toBe(true);
  });

  test('本文は passage、質問は query で埋め込み、正解の番号は質問に残さない', async () => {
    const h = deps();
    await runRecallEval(h.deps);
    const queries = h.calls.filter((c) => c.purpose === 'query');
    expect(queries.length).toBe(2 * MODELS.length);
    expect(queries.every((c) => !/K-\d/.test(c.text))).toBe(true);
    expect(h.calls.filter((c) => c.purpose === 'passage').length).toBe(docs.length * MODELS.length);
  });

  test('1モデルの読み込みが失敗したら比較未完了とし、切り替えない', async () => {
    const h = deps({
      createEmbedder: async (model: string) => {
        if (model === 'm-e5') throw new Error('download failed');
        return fakeEmbedder([], model);
      },
    });
    const r = await runRecallEval(h.deps);
    expect(r.failedModels).toEqual([{ model: 'm-e5', error: 'download failed' }]);
    expect(r.comparisonComplete).toBe(false);
    expect(r.decision).toMatchObject({ switchTo: null, reason: 'incomplete' });
    expect(r.results.some((x) => x.model === 'm-e5')).toBe(false);
  });

  test('同じ本文の埋め込みはキャッシュから再利用し、作り直さない', async () => {
    const cache = createMemoryEvalCache();
    const first = deps({ cache });
    await runRecallEval(first.deps);
    const second = deps({ cache });
    await runRecallEval(second.deps);
    expect(second.calls.filter((c) => c.purpose === 'passage')).toHaveLength(0);
  });

  test('質問が30問に届かなければ切り替えを判定しない', async () => {
    const r = await runRecallEval(deps().deps);
    expect(r.decision.reason).toBe('insufficient_questions');
    expect(r.decision.switchTo).toBeNull();
  });
});
