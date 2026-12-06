/**
 * organize-scheduled-schema.sqlite.test
 *
 * `UserSettings.noteOrganizeScheduledEnabled` (nav78 §1.5, §3.4, Q2 = (b)) as
 * every schema source declares it: off by default. The committed SQLite init
 * SQL is executed in bun:sqlite; the PostgreSQL init SQL, both Prisma schema
 * copies and the schema-change SQL files are checked to declare the same
 * column with the same default, and the SQLite schema change adds it to an
 * existing table as off.
 */
import { describe, it, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SQLITE_INIT_SQL } from '../../../../src/generated/sqlite-init-sql';
import { POSTGRES_INIT_SQL } from '../../../../src/generated/postgres-init-sql';

const BACKEND = join(import.meta.dir, '../../../..');
const read = (rel: string) => readFileSync(join(BACKEND, rel), 'utf8');
const CHANGE = 'prisma/schema-changes/20261206030000_add_note_organize_scheduled_enabled';
const NOW = '2026-12-06T00:00:00Z';

describe('noteOrganizeScheduledEnabled', () => {
  it('defaults to off in the SQLite init SQL (desktop)', () => {
    const db = new Database(':memory:');
    db.exec(SQLITE_INIT_SQL);
    db.exec(`INSERT INTO "UserSettings" ("updatedAt") VALUES ('${NOW}')`);
    expect(
      db.query('SELECT "noteOrganizeScheduledEnabled" AS v FROM "UserSettings"').get(),
    ).toEqual({ v: 0 });
  });

  it('is declared off by default in the PostgreSQL init SQL', () => {
    expect(POSTGRES_INIT_SQL).toContain(
      '"noteOrganizeScheduledEnabled" BOOLEAN NOT NULL DEFAULT false',
    );
  });

  it.each(['prisma/schema/system.prisma', 'prisma/schema.desktop/system.prisma'])(
    'is declared off by default in %s',
    (file) => {
      expect(read(file)).toMatch(/^\s*noteOrganizeScheduledEnabled\s+Boolean\s+@default\(false\)/m);
    },
  );

  it('is added as off to an existing SQLite table by the schema change', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE "UserSettings" ("id" INTEGER PRIMARY KEY)');
    db.exec('INSERT INTO "UserSettings" ("id") VALUES (1)');
    db.exec(read(`${CHANGE}.sqlite.sql`));
    expect(
      db.query('SELECT "noteOrganizeScheduledEnabled" AS v FROM "UserSettings"').get(),
    ).toEqual({ v: 0 });
  });

  it('is added as off by the PostgreSQL schema change', () => {
    expect(read(`${CHANGE}.postgresql.sql`)).toContain(
      'ADD COLUMN IF NOT EXISTS "noteOrganizeScheduledEnabled" BOOLEAN NOT NULL DEFAULT false',
    );
  });
});
