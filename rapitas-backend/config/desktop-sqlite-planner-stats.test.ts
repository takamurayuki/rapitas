/**
 * desktop-sqlite-planner-stats.test
 *
 * The startup step must leave the query planner statistics in place. Without
 * them SQLite treats every index as equally selective, so a workspace-scoped
 * read (`correlationId = ? AND workspaceId = ?`) walked the workspaceId index
 * — every row, one workspace — instead of the correlationId index. On the live
 * DB that turned a 0 ms TimelineEvent read into 815 ms and a signed-in
 * execution-status request into ~2.2 s.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { vacuumIfFragmented } from './desktop-sqlite-vacuum';
import { refreshPlannerStats } from './desktop-sqlite-planner-stats';

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may hold the handle a moment longer; the temp dir is disposable.
    }
  }
});

/** A table shaped like TimelineEvent: one workspace, many correlation ids. */
function makeDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'planner-stats-'));
  dirs.push(dir);
  const path = join(dir, 'test.db');
  const db = new Database(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE e (id INTEGER PRIMARY KEY, correlationId TEXT, workspaceId INTEGER)');
  db.exec('CREATE INDEX e_correlationId_idx ON e(correlationId)');
  db.exec('CREATE INDEX e_workspaceId_idx ON e(workspaceId)');
  const insert = db.prepare('INSERT INTO e (correlationId, workspaceId) VALUES (?, 1)');
  db.transaction(() => {
    for (let i = 0; i < 5000; i++) insert.run(`c${i}`);
  })();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
  return path;
}

/** The plan detail of a workspace-scoped lookup. */
function scopedPlan(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query("EXPLAIN QUERY PLAN SELECT * FROM e WHERE correlationId = 'c7' AND workspaceId = 1")
      .all() as Array<{ detail: string }>;
    return rows.map((r) => r.detail).join(' | ');
  } finally {
    db.close();
  }
}

describe('planner statistics at startup', () => {
  test('without statistics the scoped lookup walks the workspace index', () => {
    expect(scopedPlan(makeDb())).toContain('e_workspaceId_idx');
  });

  test('the startup step makes the scoped lookup use the correlation index', () => {
    const path = makeDb();
    vacuumIfFragmented(path);
    expect(scopedPlan(path)).toContain('e_correlationId_idx');
  });

  test('refreshPlannerStats reports success and never throws on a closed handle', () => {
    const db = new Database(makeDb());
    expect(refreshPlannerStats(db)).toBe(true);
    db.close();
    expect(refreshPlannerStats(db)).toBe(false);
  });
});
