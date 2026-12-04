#!/usr/bin/env bun
/**
 * backfill-answer-records.ts
 *
 * Builds the answer records (services/supervision/answer-records) from the
 * transitions and question.md versions already in the DB and saves them.
 * Safe to run again: existing keys are refreshed, never duplicated. Does not
 * change transitions or question.md.
 *
 * Usage: bun scripts/backfill-answer-records.ts [--dry-run]
 *
 * NOTE: With dev.js the live DB is SQLite — run with its URL, e.g.:
 *   RAPITAS_DB_PROVIDER=sqlite DATABASE_URL="file:<repo>/rapitas-desktop/.data/rapitas-dev.db" \
 *     bun scripts/backfill-answer-records.ts --dry-run
 */
import {
  collectAnswerRecords,
  type AnswerRecordReadDb,
} from '../services/supervision/answer-records/answer-record-collect';
import {
  upsertAnswerRecords,
  type AnswerRecordWriteDb,
} from '../services/supervision/answer-records/answer-record-store';

/** Result of one backfill run. */
export interface BackfillResult {
  dryRun: boolean;
  collected: number;
  created: number;
  updated: number;
  failed: number;
  /** Records with at least one field recorded as unknown. */
  withUnknown: number;
}

/**
 * Collect the records and, unless dry-run, save them.
 *
 * @param db - Prisma client (tests pass a SQLite one). / Prisma クライアント
 * @param opts - `dryRun` collects only; `now` fixes the outcome time. / 実行オプション
 * @returns Counts of the run. / 実行結果の件数
 */
export async function runBackfill(
  db: AnswerRecordReadDb & AnswerRecordWriteDb,
  opts: { dryRun: boolean; now?: Date },
): Promise<BackfillResult> {
  const records = await collectAnswerRecords(db, opts.now ?? new Date());
  const base = {
    dryRun: opts.dryRun,
    collected: records.length,
    withUnknown: records.filter((r) => r.unknownFields.length > 0).length,
  };
  if (opts.dryRun) return { ...base, created: 0, updated: 0, failed: 0 };
  return { ...base, ...(await upsertAnswerRecords(db, records)) };
}

async function main(): Promise<number> {
  // Imported lazily so tests can load this module without opening a DB connection.
  const { prisma } = await import('../config/database');
  const result = await runBackfill(prisma as unknown as AnswerRecordReadDb & AnswerRecordWriteDb, {
    dryRun: process.argv.includes('--dry-run'),
  });
  console.log(JSON.stringify(result, null, 2));
  // A partial save is not a success.
  return result.failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('[backfill-answer-records] failed:', err);
      process.exit(1);
    });
}
