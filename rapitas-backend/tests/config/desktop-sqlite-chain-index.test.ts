/**
 * desktop-sqlite-chain-index.test.ts
 *
 * Session cost totals read every AgentExecution row of a CLI chain by
 * claudeSessionId. Without an index each read scanned the table (~0.8 s and
 * ~100 MB/s of reads on the 1.1 GB desktop DB, 2026-12-07), so the index must
 * be declared, created at startup, and chosen by the planner for that read.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import { ensureDesktopSqliteDatabase } from '../../config/desktop-sqlite';
import { TASK_1560_INDEXES } from '../../config/desktop-sqlite-indexes';

const INDEX = 'AgentExecution_claudeSessionId_idx';

describe('the CLI-chain index on AgentExecution.claudeSessionId', () => {
  let dir: string;
  const prevUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chain-idx-'));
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
    expect(SQLITE_INIT_SQL).toMatch(new RegExp(`CREATE INDEX "${INDEX}" ON "AgentExecution"`));
  });

  test('is in the list checked after every startup apply', () => {
    expect(TASK_1560_INDEXES as readonly string[]).toContain(INDEX);
  });

  test('is created at startup and chosen for the chain read', async () => {
    const dbPath = join(dir, 'test.db');
    process.env.DATABASE_URL = `file:${dbPath}`;
    await ensureDesktopSqliteDatabase();
    const db = new Database(dbPath);
    try {
      const plan = db
        .query(
          'EXPLAIN QUERY PLAN SELECT "id" FROM "AgentExecution" WHERE "claudeSessionId" IN (?, ?)',
        )
        .all('a', 'b') as Array<{ detail: string }>;
      const detail = plan.map((p) => p.detail).join(' | ');
      expect(detail).toContain(INDEX);
      expect(detail).not.toMatch(/SCAN "?AgentExecution"?(?! USING)/);
    } finally {
      db.close();
    }
  });
});
