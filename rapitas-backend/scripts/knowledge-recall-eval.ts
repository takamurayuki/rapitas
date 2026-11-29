#!/usr/bin/env bun
/**
 * knowledge-recall-eval.ts
 *
 * Read-only evaluation of knowledge recall (task 1606): for past questions
 * whose answers declared the knowledge they used, measures hit@5 and MRR per
 * embedding model × retrieval method and decides whether a switch is
 * justified. This file only wires the live DB, the per-model SQLite cache
 * (data/eval/<model>.vectors.db, never the production index) and the facet
 * index into services/memory/recall/recall-eval-runner.ts.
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
import { getConfiguredEmbeddingModel } from '../services/memory/rag/embedding';
import { getFacetDb, resolveCandidates } from '../services/memory/recall/facet-index';
import { formatEvalJson, formatEvalReport } from '../services/memory/recall/recall-eval-scoring';
import { runRecallEval, type EvalCache } from '../services/memory/recall/recall-eval-runner';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Per-model SQLite cache of passage embeddings, separate from the production index. */
function sqliteEvalCache(): EvalCache & { close(): void } {
  const dir = join(__dirname, '../data/eval');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const dbs = new Map<string, Database>();
  const open = (model: string) => {
    let db = dbs.get(model);
    if (!db) {
      db = new Database(join(dir, `${model.replace(/[^\w.-]+/g, '_')}.vectors.db`));
      db.run(
        'CREATE TABLE IF NOT EXISTS v (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, vec TEXT NOT NULL)',
      );
      dbs.set(model, db);
    }
    return db;
  };
  return {
    get: (model, id, hash) => {
      const row = open(model).query('SELECT hash, vec FROM v WHERE id = ?').get(id) as {
        hash: string;
        vec: string;
      } | null;
      return row && row.hash === hash ? (JSON.parse(row.vec) as number[]) : null;
    },
    set: (model, id, hash, vec) => {
      open(model).run('INSERT OR REPLACE INTO v (id, hash, vec) VALUES (?, ?, ?)', [
        id,
        hash,
        JSON.stringify(vec),
      ]);
    },
    close: () => {
      for (const db of dbs.values()) db.close();
    },
  };
}

async function main(): Promise<void> {
  const models = arg('--models')?.split(',').filter(Boolean) ?? [...EVAL_EMBEDDING_MODELS];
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
  const allIds = (
    await prisma.knowledgeEntry.findMany({
      where: { validationStatus: { not: 'rejected' } },
      select: { id: true },
    })
  ).map((r) => r.id);
  const facetStore = getFacetDb();
  const cache = sqliteEvalCache();
  try {
    const run = await runRecallEval({
      files,
      themeOf: (id) => tasks.get(id) ?? null,
      allIds,
      loadRows: (ids) =>
        prisma.knowledgeEntry.findMany({
          where: { id: { in: ids } },
          select: { id: true, title: true, content: true },
        }),
      createEmbedder: (model) => createModelEmbedder(model),
      cache,
      resolveFacetCandidates: (facets, corpusIds) =>
        resolveCandidates(facetStore, facets, corpusIds).candidateIds,
      models,
      baseline: getConfiguredEmbeddingModel(),
      maxQuestions: Number(arg('--max-questions') ?? 200),
      extra: Number(arg('--extra') ?? 2000),
    });
    const failed = run.failedModels.map((f) => `- ${f.model}: ${f.error}`).join('\n');
    console.log(
      process.argv.includes('--json')
        ? formatEvalJson(
            {
              questions: run.questions,
              noGold: run.noGold,
              corpus: run.corpus,
              failedModels: run.failedModels,
              decision: run.decision,
            },
            run.results,
          )
        : [
            `質問 ${run.questions} 件（正解なし ${run.noGold} 件は除外） / コーパス ${run.corpus} 件`,
            '',
            formatEvalReport(run.results),
            '',
            failed ? `読み込めなかったモデル（比較は未完了）:\n${failed}` : '全モデルの比較が完了',
            `切り替えの判定: ${run.decision.switchTo ?? 'なし'}（${run.decision.reason}）`,
          ].join('\n'),
    );
  } finally {
    cache.close();
  }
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
