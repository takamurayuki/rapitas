#!/usr/bin/env bun
/**
 * backfill-knowledge-facets.ts
 *
 * Builds the structural facet index (data/knowledge-facets.db, task 1606) for
 * every KB row not indexed yet, in id-ordered batches with a pause between
 * them so a live backend is not starved. Idempotent: re-running only picks up
 * rows without a facet-state row. Never writes KnowledgeEntry.
 *
 * Usage: bun scripts/backfill-knowledge-facets.ts [--batch 200] [--pause-ms 200] [--max 0]
 *
 * NOTE: With dev.js the live DB is SQLite — run with its URL, e.g.:
 *   RAPITAS_DB_PROVIDER=sqlite DATABASE_URL="file:<repo>/rapitas-desktop/.data/rapitas-dev.db" \
 *     bun scripts/backfill-knowledge-facets.ts
 */
import {
  getFacetDb,
  indexPendingFacets,
  type FacetReadDb,
} from '../services/memory/recall/facet-index';

function numArg(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isInteger(v) && v >= 0 ? v : fallback;
}

async function main(): Promise<void> {
  const batch = Math.max(1, numArg('--batch', 200));
  const pauseMs = numArg('--pause-ms', 200);
  const max = numArg('--max', 0);
  const { prisma } = await import('../config/database');
  const ids = (
    await prisma.knowledgeEntry.findMany({
      where: { validationStatus: { not: 'rejected' } },
      select: { id: true },
      orderBy: { id: 'asc' },
    })
  ).map((r) => r.id);
  const store = getFacetDb();
  let total = 0;
  for (;;) {
    const n = await indexPendingFacets({
      db: prisma as unknown as FacetReadDb,
      store,
      allIds: ids,
      limit: batch,
    });
    total += n;
    if (n === 0 || (max > 0 && total >= max)) break;
    console.log(`[backfill-knowledge-facets] indexed ${total} / ${ids.length}`);
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  console.log(`[backfill-knowledge-facets] done: ${total} rows indexed (eligible ${ids.length})`);
}

if (import.meta.main) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[backfill-knowledge-facets] failed:', err);
      process.exit(1);
    });
}
