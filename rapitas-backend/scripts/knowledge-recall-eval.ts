#!/usr/bin/env bun
/**
 * knowledge-recall-eval.ts
 *
 * Read-only evaluation of knowledge recall (task 1606): for past questions
 * whose answers declared the knowledge they used, measures hit@5 and MRR per
 * embedding model × retrieval method (vector / lexical / hybrid /
 * hybrid+facet). Embeddings go to data/eval/<model>.vectors.db, never the
 * production index. Prints the bias note with every report.
 *
 * Usage: bun scripts/knowledge-recall-eval.ts [--models a,b] [--max-questions 200] [--extra 2000] [--json]
 *
 * NOTE: embedding ~2k rows × 3 models uses CPU for a long time; run it when the
 * backend is idle. First use downloads the models from huggingface.co.
 * With dev.js the live DB is SQLite — run with its URL, e.g.:
 *   RAPITAS_DB_PROVIDER=sqlite DATABASE_URL="file:<repo>/rapitas-desktop/.data/rapitas-dev.db" \
 *     bun scripts/knowledge-recall-eval.ts
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { createModelEmbedder, EVAL_EMBEDDING_MODELS } from '../services/memory/rag/embedding-multi';
import { cosineSimilarity, createContentHash } from '../services/memory/utils';
import { fuseRankings } from '../services/memory/recall/rank-fusion';
import {
  buildLexicalIndex,
  prepareLexicalQuery,
  scoreDocument,
  toBigramCodes,
} from '../services/memory/recall/lexical-index';
import { getFacetDb, resolveCandidates, type Facet } from '../services/memory/recall/facet-index';
import { parseQuestionOptionsBlock } from '../services/workflow/question-options-parser';
import {
  aggregateEval,
  extractGoldIds,
  formatEvalReport,
  sampleCorpusIds,
  stripKnowledgeRefs,
  type EvalSummary,
} from '../services/memory/recall/recall-eval-scoring';

const TOP = 20;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

interface EvalQuestion {
  taskId: number;
  themeId: number | null;
  query: string;
  gold: number[];
  facets: Facet[];
}

/** Cached passage embeddings per model, keyed by entry id + content hash. */
function openEvalStore(model: string): Database {
  const dir = join(__dirname, '../data/eval');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, `${model.replace(/[^\w.-]+/g, '_')}.vectors.db`));
  db.run(
    'CREATE TABLE IF NOT EXISTS v (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, vec TEXT NOT NULL)',
  );
  return db;
}

const rankBy = (scores: Map<number, number>) =>
  [...scores]
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([id]) => id);

async function main(): Promise<void> {
  const models = arg('--models')?.split(',').filter(Boolean) ?? [...EVAL_EMBEDDING_MODELS];
  const maxQ = Number(arg('--max-questions') ?? 200);
  const extra = Number(arg('--extra') ?? 2000);
  const { prisma } = await import('../config/database');

  const files = await prisma.workflowFileVersion.findMany({
    where: { fileType: 'question' },
    select: { taskId: true, content: true },
    orderBy: { id: 'desc' },
  });
  const tasks = new Map(
    (await prisma.task.findMany({ select: { id: true, themeId: true } })).map((t) => [
      t.id,
      t.themeId,
    ]),
  );
  const questions: EvalQuestion[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const gold = extractGoldIds(f.content);
    const query = stripKnowledgeRefs(f.content).slice(0, 3000);
    if (gold.length === 0 || seen.has(query)) continue;
    seen.add(query);
    const themeId = tasks.get(f.taskId) ?? null;
    const kind = parseQuestionOptionsBlock(f.content)?.kind;
    const facets: Facet[] = [
      ...(themeId != null ? [{ type: 'theme' as const, value: String(themeId) }] : []),
      ...(kind ? [{ type: 'question_kind' as const, value: kind }] : []),
    ];
    questions.push({ taskId: f.taskId, themeId, query, gold, facets });
    if (questions.length >= maxQ) break;
  }
  const allIds = (
    await prisma.knowledgeEntry.findMany({
      where: { validationStatus: { not: 'rejected' } },
      select: { id: true },
    })
  ).map((r) => r.id);
  const corpusIds = sampleCorpusIds(
    allIds,
    questions.flatMap((q) => q.gold),
    extra,
  );
  const rows = await prisma.knowledgeEntry.findMany({
    where: { id: { in: corpusIds } },
    select: { id: true, title: true, content: true },
  });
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
  const facetStore = getFacetDb();
  const out: Array<{ model: string; method: string } & EvalSummary> = [];
  const lexicalCases = questions.map((q) => ({
    gold: q.gold,
    ranked: lexRank(q.query).slice(0, TOP),
  }));
  out.push({ model: '-', method: 'lexical', ...aggregateEval(lexicalCases) });

  for (const model of models) {
    const embed = await createModelEmbedder(model);
    const store = openEvalStore(model);
    const vectors = new Map<number, number[]>();
    for (const r of rows) {
      const hash = createContentHash(`${r.title}\n${r.content}`);
      const cached = store.query('SELECT hash, vec FROM v WHERE id = ?').get(r.id) as {
        hash: string;
        vec: string;
      } | null;
      if (cached?.hash === hash) {
        vectors.set(r.id, JSON.parse(cached.vec));
        continue;
      }
      const v = await embed(`${r.title}\n${r.content}`, 'passage');
      store.run('INSERT OR REPLACE INTO v (id, hash, vec) VALUES (?, ?, ?)', [
        r.id,
        hash,
        JSON.stringify(v),
      ]);
      vectors.set(r.id, v);
    }
    const byMethod: Record<string, Array<{ gold: number[]; ranked: number[] }>> = {
      vector: [],
      hybrid: [],
      'hybrid+facet': [],
    };
    for (const q of questions) {
      const qv = await embed(q.query, 'query');
      const vec = rankBy(new Map([...vectors].map(([id, v]) => [id, cosineSimilarity(qv, v)])));
      const lex = lexRank(q.query);
      const fuse = (a: number[], b: number[]) =>
        fuseRankings(a.slice(0, TOP * 2), b.slice(0, TOP * 2)).map((f) => f.id);
      const cand = resolveCandidates(facetStore, q.facets, corpusIds).candidateIds;
      const keep = (ids: number[]) => (cand ? ids.filter((id) => cand.has(id)) : ids);
      byMethod.vector.push({ gold: q.gold, ranked: vec.slice(0, TOP) });
      byMethod.hybrid.push({ gold: q.gold, ranked: fuse(vec, lex).slice(0, TOP) });
      byMethod['hybrid+facet'].push({
        gold: q.gold,
        ranked: fuse(keep(vec), keep(lex)).slice(0, TOP),
      });
    }
    for (const [method, cases] of Object.entries(byMethod))
      out.push({ model, method, ...aggregateEval(cases) });
    store.close();
  }
  console.log(
    process.argv.includes('--json')
      ? JSON.stringify({ questions: questions.length, corpus: rows.length, results: out }, null, 2)
      : `質問 ${questions.length} 件 / コーパス ${rows.length} 件\n\n${formatEvalReport(out)}`,
  );
}

if (import.meta.main) {
  if (process.argv.includes('--json')) process.env.LOG_LEVEL = 'silent';
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[knowledge-recall-eval] failed:', err);
      process.exit(1);
    });
}
