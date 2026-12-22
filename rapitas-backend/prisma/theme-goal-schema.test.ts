/**
 * theme-goal-schema.test
 *
 * Theme.projectId must agree in every place the schema lives (prisma/schema,
 * schema.desktop, both init SQLs, the hand-written migrations), and a new
 * database must empty it when the goal is deleted. Uses bun:sqlite only.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'fs';
import { join } from 'path';
import { POSTGRES_INIT_SQL } from '../src/generated/postgres-init-sql';
import { SQLITE_INIT_SQL } from '../src/generated/sqlite-init-sql';

const read = (path: string) => readFileSync(join(__dirname, path), 'utf8');

describe('Theme.projectId in the schema', () => {
  test.each(['schema', 'schema.desktop'])(
    '%s defines the column and both relation sides',
    (dir) => {
      const core = read(`${dir}/core.prisma`);
      const theme = core.match(/^model Theme \{([^]*?)^\}/m)?.[1] ?? '';
      const project = core.match(/^model Project \{([^]*?)^\}/m)?.[1] ?? '';
      expect(theme).toMatch(/^\s*projectId\s+Int\?/m);
      expect(theme).toMatch(/project\s+Project\?\s+@relation\(.*onDelete: SetNull\)/);
      expect(project).toMatch(/^\s*themes\s+Theme\[\]/m);
    },
  );

  test('SQLite init SQL declares the column and its foreign key', () => {
    const table = SQLITE_INIT_SQL.match(/CREATE TABLE "Theme" \(([^]*?)\n\);/)?.[1] ?? '';
    expect(table).toMatch(/"projectId" INTEGER/);
    expect(table).toMatch(
      /FOREIGN KEY \("projectId"\) REFERENCES "Project" \("id"\) ON DELETE SET NULL/,
    );
  });

  test('PostgreSQL init SQL declares the column and its foreign key', () => {
    const table = POSTGRES_INIT_SQL.match(/CREATE TABLE "Theme" \(([^]*?)\n\);/)?.[1] ?? '';
    expect(table).toMatch(/"projectId" INTEGER/);
    expect(POSTGRES_INIT_SQL).toMatch(/"Theme_projectId_fkey"[^;]*ON DELETE SET NULL/);
  });

  test.each(['sqlite', 'postgresql'])('the %s migration SQL adds the column', (dialect) => {
    const sql = read(`schema-changes/20261223010000_add_theme_project.${dialect}.sql`);
    expect(sql).toContain('"Theme"');
    expect(sql).toContain('"projectId"');
  });
});

describe('a new SQLite database', () => {
  test('scene 6: deleting the goal keeps the theme with a null projectId', () => {
    const db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(SQLITE_INIT_SQL);
    db.exec(`INSERT INTO "Project" ("id", "name", "updatedAt") VALUES (1, 'g', CURRENT_TIMESTAMP)`);
    db.exec(
      `INSERT INTO "Theme" ("id", "name", "projectId", "updatedAt") VALUES (1, 't', 1, CURRENT_TIMESTAMP)`,
    );
    db.exec('DELETE FROM "Project" WHERE "id" = 1');
    expect(db.query('SELECT "id", "projectId" FROM "Theme"').all()).toEqual([
      { id: 1, projectId: null },
    ]);
    db.close();
  });
});
