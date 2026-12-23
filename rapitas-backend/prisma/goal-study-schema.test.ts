/**
 * goal-study-schema.test
 *
 * GoalStudyConfig and GoalStudyResult must agree in every place the schema
 * lives, and a database built by the desktop startup must keep a result when
 * its task is deleted and drop everything when its goal is deleted.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureDesktopSqliteDatabase } from '../config/desktop-sqlite';
import { POSTGRES_INIT_SQL } from '../src/generated/postgres-init-sql';
import { SQLITE_INIT_SQL } from '../src/generated/sqlite-init-sql';

const prismaDir = __dirname;
const MODELS = ['GoalStudyConfig', 'GoalStudyResult'];
const INDEXES = [
  'GoalStudyConfig_projectId_key',
  'GoalStudyConfig_workspaceId_idx',
  'GoalStudyResult_workspaceId_idx',
  'GoalStudyResult_projectId_solvedOn_idx',
  'GoalStudyResult_taskId_idx',
];

function readSchemaDir(dir: string): string {
  const full = join(prismaDir, dir);
  return readdirSync(full)
    .filter((f) => f.endsWith('.prisma'))
    .map((f) => readFileSync(join(full, f), 'utf8'))
    .join('\n');
}

describe('GoalStudy schema copies', () => {
  test.each(['schema', 'schema.desktop'])(
    '%s defines both models and the back relations',
    (dir) => {
      const text = readSchemaDir(dir);
      for (const model of MODELS) expect(text.split(`model ${model} {`)).toHaveLength(2);
      const core = readFileSync(join(prismaDir, dir, 'core.prisma'), 'utf8');
      expect(core).toMatch(/studyConfig\s+GoalStudyConfig\?/);
      expect(core.match(/studyResults\s+GoalStudyResult\[\]/g)).toHaveLength(2);
    },
  );

  test.each([
    ['SQLite init SQL', SQLITE_INIT_SQL],
    ['PostgreSQL init SQL', POSTGRES_INIT_SQL],
  ])('%s creates both tables and their indexes', (_name, sql) => {
    for (const model of MODELS) expect(sql).toContain(`CREATE TABLE "${model}"`);
    for (const index of INDEXES) expect(sql).toContain(`INDEX "${index}"`);
  });

  test.each(['sqlite', 'postgresql'])(
    'the %s migration SQL creates the same objects',
    (dialect) => {
      const sql = readFileSync(
        join(prismaDir, 'schema-changes', `20261224010000_add_goal_study.${dialect}.sql`),
        'utf8',
      );
      for (const model of MODELS) expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "${model}"`);
      for (const index of INDEXES) expect(sql).toContain(`"${index}"`);
      expect(sql).toContain('ON DELETE SET NULL');
      expect(sql).toContain('ON DELETE CASCADE');
    },
  );
});

describe('a desktop SQLite database made at startup', () => {
  let dir: string;
  const prevUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'goal-study-'));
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

  test.each(['fresh', 'existing without the study tables'])(
    '新しい SQLite の DB でタスクとゴールの削除時の扱いが決定どおりになる (%s)',
    async (kind) => {
      const dbPath = join(dir, 'test.db');
      process.env.DATABASE_URL = `file:${dbPath}`;
      await ensureDesktopSqliteDatabase();
      if (kind !== 'fresh') {
        const old = new Database(dbPath);
        old.exec('DROP TABLE "GoalStudyResult"; DROP TABLE "GoalStudyConfig";');
        old.close();
        await ensureDesktopSqliteDatabase();
      }
      const db = new Database(dbPath);
      try {
        db.exec('PRAGMA foreign_keys = ON;');
        db.exec(`
          INSERT INTO "Project" ("id","name","updatedAt") VALUES (1,'goal',CURRENT_TIMESTAMP);
          INSERT INTO "Task" ("id","title","projectId","updatedAt")
            VALUES (7,'task',1,CURRENT_TIMESTAMP);
          INSERT INTO "GoalStudyConfig" ("projectId","kindsJson","fieldsJson","updatedAt")
            VALUES (1,'[]','[]',CURRENT_TIMESTAMP);
          INSERT INTO "GoalStudyResult"
            ("projectId","taskId","kindId","score","mistakesJson","solvedOn")
            VALUES (1,7,'a',62,'[]','2026-12-01');
        `);
        const results = () =>
          db.query('SELECT "taskId", "score" FROM "GoalStudyResult"').all() as unknown[];
        db.exec('DELETE FROM "Task" WHERE "id" = 7');
        expect(results()).toEqual([{ taskId: null, score: 62 }]);
        db.exec('DELETE FROM "Project" WHERE "id" = 1');
        expect(results()).toEqual([]);
        expect(db.query('SELECT * FROM "GoalStudyConfig"').all()).toEqual([]);
      } finally {
        db.close();
      }
    },
  );
});
