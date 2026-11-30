/**
 * recall-eval-runner
 *
 * The body of the recall evaluation (task 1606), with every collaborator
 * injected (question files, KB rows, model factory, embedding cache, facet
 * resolver) so the whole path — questions → corpus → embeddings → ranking →
 * hit@5 / MRR → switch decision — runs in tests without a DB or a model
 * download. Every model and method sees the SAME questions and corpus; a model
 * that fails to load makes the comparison incomplete.
 * NOT responsible for wiring the live DB / SQLite cache (scripts/knowledge-recall-eval.ts).
 */
import { cosineSimilarity, createContentHash } from '../utils';
import { fuseRankings } from './rank-fusion';
import {
  buildLexicalIndex,
  prepareLexicalQuery,
  scoreDocument,
  toBigramCodes,
} from './lexical-index';
import type { Facet } from './facet-derive';
import {
  aggregateEval,
  collectEvalQuestions,
  decideModelSwitch,
  EVAL_BIAS_NOTE,
  sampleCorpusIds,
  type EvalQuestion,
  type EvalSummary,
  type SwitchDecision,
} from './recall-eval-scoring';
import type { EmbeddingPurpose } from '../rag/embedding-multi';

const TOP = 20;

type Embedder = (text: string, purpose: EmbeddingPurpose) => Promise<number[]>;

/** Passage-embedding cache keyed by model, entry id and content hash. */
export interface EvalCache {
  get(model: string, id: number, hash: string): number[] | null;
  set(model: string, id: number, hash: string, vec: number[]): void;
}

/** Collaborators of {@link runRecallEval}. */
export interface EvalDeps {
  files: Array<{ taskId: number; content: string }>;
  themeOf: (taskId: number) => number | null;
  allIds: number[];
  loadRows: (ids: number[]) => Promise<Array<{ id: number; title: string; content: string }>>;
  createEmbedder: (model: string) => Promise<Embedder>;
  cache: EvalCache;
  resolveFacetCandidates: (facets: Facet[], corpusIds: number[]) => Set<number> | null;
  models: string[];
  /** Current production model (the switch baseline). */
  baseline: string;
  maxQuestions: number;
  extra: number;
}

/** Result of one evaluation run. */
export interface EvalRun {
  questions: number;
  noGold: number;
  unrestored: number;
  corpus: number;
  note: string;
  results: Array<{ model: string; method: string } & EvalSummary>;
  failedModels: Array<{ model: string; error: string }>;
  comparisonComplete: boolean;
  decision: SwitchDecision;
}

/**
 * In-memory {@link EvalCache} (tests, single runs).
 *
 * @returns Cache. / キャッシュ
 */
export function createMemoryEvalCache(): EvalCache {
  const m = new Map<string, { hash: string; vec: number[] }>();
  return {
    get: (model, id, hash) => {
      const hit = m.get(`${model}\u0000${id}`);
      return hit && hit.hash === hash ? hit.vec : null;
    },
    set: (model, id, hash, vec) => {
      m.set(`${model}\u0000${id}`, { hash, vec });
    },
  };
}

const rankBy = (scores: Map<number, number>) =>
  [...scores]
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([id]) => id);

const facetsOf = (q: EvalQuestion): Facet[] => [
  ...(q.themeId != null ? [{ type: 'theme' as const, value: String(q.themeId) }] : []),
  ...(q.questionKind ? [{ type: 'question_kind' as const, value: q.questionKind }] : []),
];

/**
 * Run the evaluation end to end with the injected collaborators.
 *
 * @param deps - Data, model factory, cache, facet resolver, limits. / 依存
 * @returns Metrics per (model, method), failures and the switch decision. / 評価結果
 */
export async function runRecallEval(deps: EvalDeps): Promise<EvalRun> {
  const collected = collectEvalQuestions(deps.files, deps.themeOf, deps.maxQuestions);
  const { noGold } = collected;
  const corpusIds = sampleCorpusIds(
    deps.allIds,
    collected.questions.flatMap((q) => q.gold),
    deps.extra,
  );
  const rows = await deps.loadRows(corpusIds);
  const recoverableIds = new Set(rows.map((row) => row.id));
  const questions = collected.questions
    .map((q) => ({ ...q, gold: q.gold.filter((id) => recoverableIds.has(id)) }))
    .filter((q) => q.gold.length > 0);
  const unrestored = collected.unrestored + collected.questions.length - questions.length;
  const lexIndex = buildLexicalIndex(
    rows.map((r) => ({
      ...r,
      forgettingStage: 'active',
      validationStatus: 'pending',
      themeId: null,
      category: 'general',
    })),
  );
  const lexRank = (q: string) => {
    const codes = toBigramCodes(prepareLexicalQuery(q));
    return rankBy(
      new Map(
        lexIndex.docs.map((d) => [
          d.id,
          scoreDocument(codes, d.codes, lexIndex.idf, lexIndex.unseenIdf),
        ]),
      ),
    );
  };
  const summarize = (cases: Array<{ gold: number[]; ranked: number[] }>) => {
    const s = aggregateEval(cases);
    // NOTE: questions without gold are out of the denominator but reported.
    return { ...s, skippedNoGold: s.skippedNoGold + noGold };
  };
  const results: EvalRun['results'] = [];
  results.push({
    model: '-',
    method: 'lexical',
    ...summarize(questions.map((q) => ({ gold: q.gold, ranked: lexRank(q.query).slice(0, TOP) }))),
  });
  const failedModels: EvalRun['failedModels'] = [];
  for (const model of deps.models) {
    let embed: Embedder;
    const vectors = new Map<number, number[]>();
    const byMethod: Record<string, Array<{ gold: number[]; ranked: number[] }>> = {
      vector: [],
      hybrid: [],
      'hybrid+facet': [],
    };
    try {
      embed = await deps.createEmbedder(model);
      for (const r of rows) {
        const text = `${r.title}\n${r.content}`;
        const hash = createContentHash(text);
        const cached = deps.cache.get(model, r.id, hash);
        const vec = cached ?? (await embed(text, 'passage'));
        if (vec.length === 0 || vec.some((n) => !Number.isFinite(n))) {
          throw new Error('評価用の本文ベクトルが不正です');
        }
        if (!cached) deps.cache.set(model, r.id, hash, vec);
        vectors.set(r.id, vec);
      }
      for (const q of questions) {
        const qv = await embed(q.query, 'query');
        if (
          qv.length === 0 ||
          qv.some((n) => !Number.isFinite(n)) ||
          [...vectors.values()].some((v) => v.length !== qv.length)
        ) {
          throw new Error('評価用の検索ベクトルの次元が本文と一致しません');
        }
        const vec = rankBy(new Map([...vectors].map(([id, v]) => [id, cosineSimilarity(qv, v)])));
        const lex = lexRank(q.query);
        const fuse = (a: number[], b: number[]) =>
          fuseRankings(a.slice(0, TOP * 2), b.slice(0, TOP * 2)).map((f) => f.id);
        const cand = deps.resolveFacetCandidates(facetsOf(q), corpusIds);
        const keep = (ids: number[]) => (cand ? ids.filter((id) => cand.has(id)) : ids);
        byMethod.vector.push({ gold: q.gold, ranked: vec.slice(0, TOP) });
        byMethod.hybrid.push({ gold: q.gold, ranked: fuse(vec, lex).slice(0, TOP) });
        byMethod['hybrid+facet'].push({
          gold: q.gold,
          ranked: fuse(keep(vec), keep(lex)).slice(0, TOP),
        });
      }
    } catch (err) {
      // A failed model is reported, never replaced by another model's success.
      failedModels.push({ model, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    for (const [method, cases] of Object.entries(byMethod)) {
      results.push({ model, method, ...summarize(cases) });
    }
  }
  const comparisonComplete =
    failedModels.length === 0 &&
    questions.length > 0 &&
    deps.models.includes(deps.baseline) &&
    deps.models.length >= 2;
  return {
    questions: questions.length,
    noGold,
    unrestored,
    corpus: rows.length,
    note: EVAL_BIAS_NOTE,
    results,
    failedModels,
    comparisonComplete,
    decision: decideModelSwitch(results, { baseline: deps.baseline, complete: comparisonComplete }),
  };
}
