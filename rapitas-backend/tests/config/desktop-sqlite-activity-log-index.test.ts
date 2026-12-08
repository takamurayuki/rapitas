/**
 * desktop-sqlite-activity-log-index.test.ts
 *
 * The iteration budget reads a task's ActivityLog rows by taskId + action every
 * scheduler tick (window reset, execution segments). ActivityLog had only a
 * workspaceId index, so each read scanned all ~66k rows (2026-12-07 CPU fix);
 * the index must be declared, created at startup, and chosen for both reads.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import { ensureDesktopSqliteDatabase } from '../../config/desktop-sqlite';
import { TASK_1560_INDEXES } from '../../config/desktop-sqlite-indexes';

const INDEX = 'ActivityLog_taskId_action_createdAt_idx';

const READS = [
  'SELECT "createdAt" FROM "ActivityLog" WHERE "taskId" = ? AND "action" = ? ORDER BY "createdAt" DESC LIMIT 1',
  'SELECT "metadata" FROM "ActivityLog" WHERE "taskId" = ? AND "action" = ?',
];

describe('the task/action index on ActivityLog', () => {
  let dir: string;
  const prevUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'activity-idx-'));
  });
  afterEach(() => {
    if (prevUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevUrl;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A leftover temp dir is harmless (Windows may hold the handle briefly).
    }
  });

  test('is declared by the generated init SQL', () => {
    expect(SQLITE_INIT_SQL).toMatch(new RegExp(`CREATE INDEX "${INDEX}" ON "ActivityLog"`));
  });

  test('is in the list checked after every startup apply', () => {
    expect(TASK_1560_INDEXES as readonly string[]).toContain(INDEX);
  });

  test('is created at startup and chosen for the per-task reads', async () => {
    const dbPath = join(dir, 'test.db');
    process.env.DATABASE_URL = `file:${dbPath}`;
    await ensureDesktopSqliteDatabase();
    const db = new Database(dbPath);
    try {
      for (const sql of READS) {
        const plan = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(1, 'x') as Array<{
          detail: string;
        }>;
        const detail = plan.map((p) => p.detail).join(' | ');
        expect(detail).toContain(INDEX);
        expect(detail).not.toContain('TEMP B-TREE');
      }
    } finally {
      db.close();
    }
  });
});
