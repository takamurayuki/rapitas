#!/usr/bin/env bun
/**
 * supervisor-shadow-deviation.ts
 *
 * Read-only count of the shadow answers' questions by who moved off the
 * recommended option (ラピ, the operator, both). Tells whether a mismatch is
 * ラピ's own miss (rapi_deviated) or the operator knowing more than the
 * question said (operator_deviated). Only reads rows; writes nothing.
 *
 * Usage: bun scripts/supervisor-shadow-deviation.ts [--json] [--variant withoutKnowledge]
 *
 * NOTE: With dev.js the live DB is SQLite — run with its URL, e.g.:
 *   RAPITAS_DB_PROVIDER=sqlite DATABASE_URL="file:<repo>/rapitas-desktop/.data/rapitas-dev.db" \
 *     bun scripts/supervisor-shadow-deviation.ts
 */
import type { ShadowVariantName } from '../services/supervision/shadow/shadow-types';
import { readShadowRows } from '../services/supervision/shadow/shadow-records';
import { countDeviations, type DeviationReport } from './supervisor-shadow-deviation-scoring';

/** Plain-text form of the report. */
export function formatDeviationReport(report: DeviationReport): string {
  const lines = [
    `影の回答の問いごとの種類（${report.variant}）`,
    ...Object.entries(report.questions).map(([kind, n]) => `  ${kind}: ${n}`),
    `  不一致だった回答（行）数: ${report.mismatchedAnswers}`,
    `  読めない行: ${report.unreadable}`,
  ];
  return lines.join('\n');
}

/**
 * The script's entry: read the stored shadow rows and render the report.
 *
 * @param db - Prisma client slice (read only). / 読み取り用クライアント
 * @param argv - Command line arguments (`--json`, `--variant`). / 引数
 * @returns The text to print. / 出力する文字列
 */
export async function runDeviationReport(
  db: Parameters<typeof readShadowRows>[0],
  argv: string[],
): Promise<string> {
  const at = argv.indexOf('--variant');
  const variant: ShadowVariantName =
    at >= 0 && argv[at + 1] === 'withoutKnowledge' ? 'withoutKnowledge' : 'withKnowledge';
  const { stored, unreadable } = await readShadowRows(db);
  const report = countDeviations(
    stored.map((s) => s.row),
    variant,
    unreadable,
  );
  return argv.includes('--json') ? JSON.stringify(report, null, 2) : formatDeviationReport(report);
}

async function main(): Promise<void> {
  if (process.argv.includes('--json')) process.env.LOG_LEVEL = 'silent';
  // Imported lazily so tests can load the module without opening a DB connection.
  const { prisma } = await import('../config/database');
  console.log(
    await runDeviationReport(
      prisma as unknown as Parameters<typeof readShadowRows>[0],
      process.argv,
    ),
  );
}

if (import.meta.main) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[supervisor-shadow-deviation] failed:', err);
      process.exit(1);
    });
}
