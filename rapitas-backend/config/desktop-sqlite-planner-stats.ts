/**
 * desktop-sqlite-planner-stats
 *
 * Keeps SQLite's query planner statistics (sqlite_stat1) current on the
 * desktop database. It never decides whether startup continues.
 */
import { createLogger } from './logger';

const log = createLogger('desktop-sqlite-planner-stats');

/**
 * Rows ANALYZE samples per index. Bounds the cost on a large DB: the live
 * 1 GB file took 241 ms at this limit.
 */
const ANALYSIS_LIMIT = 400;

/**
 * Refreshes the planner statistics with `PRAGMA optimize`.
 *
 * NOTE: Without sqlite_stat1 every index looks equally selective, and the
 * workspace scoping added to signed-in reads made SQLite pick the workspaceId
 * index (all rows of one workspace) over a selective one — 815 ms instead of
 * 0 ms on TimelineEvent. 0x10002 makes optimize analyze every table, which a
 * DB that never had statistics needs; later runs only touch tables that
 * changed enough.
 *
 * @param database - Open bun:sqlite handle, before the Prisma engine starts / Prisma 起動前の接続
 * @returns true when the statistics were refreshed / 更新できたら true
 */
export function refreshPlannerStats(database: import('bun:sqlite').Database): boolean {
  try {
    const started = performance.now();
    database.exec(`PRAGMA analysis_limit = ${ANALYSIS_LIMIT};`);
    database.exec('PRAGMA optimize = 0x10002;');
    log.info(
      { durationMs: Math.round(performance.now() - started) },
      'Refreshed SQLite planner statistics',
    );
    return true;
  } catch (err) {
    log.warn({ err }, 'Planner statistics refresh failed (non-fatal)');
    return false;
  }
}
