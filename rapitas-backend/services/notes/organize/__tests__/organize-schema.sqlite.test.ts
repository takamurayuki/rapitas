/**
 * organize-schema.sqlite.test
 *
 * The folder organizer's schema as the desktop database gets it (nav78 §3.2,
 * §3.5): the committed SQLite init SQL is executed in bun:sqlite — the
 * Note.organizeExempt default, the three new tables keyed as the design says,
 * and their rows going with the note (Cascade) but not with a folder (no FK:
 * the organizer and the folder delete clear them themselves). The PostgreSQL
 * init SQL is checked to declare the same, and an existing desktop database
 * gets the new tables through the self-heal's table creation.
 */
import { describe, it, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SQLITE_INIT_SQL } from '../../../../src/generated/sqlite-init-sql';
import { POSTGRES_INIT_SQL } from '../../../../src/generated/postgres-init-sql';

const NOW = '2026-12-06T00:00:00Z';

function fresh(): Database {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SQLITE_INIT_SQL);
  db.exec(`INSERT INTO "NoteFolder" ("id","name","updatedAt") VALUES (5,'f','${NOW}')`);
  db.exec(`INSERT INTO "Note" ("id","title","updatedAt","folderId") VALUES ('n','n','${NOW}',5)`);
  return db;
}

const count = (db: Database, table: string) =>
  (db.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;

describe('the SQLite init SQL (desktop)', () => {
  it('defaults Note.organizeExempt to false', () => {
    const db = fresh();
    expect(db.query('SELECT "organizeExempt" FROM "Note"').get()).toEqual({ organizeExempt: 0 });
  });

  it('keys the placement record and the carry-over by note, and runs by an autoincrement id', () => {
    const db = fresh();
    db.exec(`INSERT INTO "NoteAutoOrganization" ("noteId","folderId","runId") VALUES ('n',5,1)`);
    expect(() =>
      db.exec(`INSERT INTO "NoteAutoOrganization" ("noteId","folderId","runId") VALUES ('n',5,2)`),
    ).toThrow();
    db.exec(`INSERT INTO "NoteOrganizeCarryover" ("noteId","runId") VALUES ('n',1)`);
    expect(db.query('SELECT * FROM "NoteOrganizeCarryover"').get()).toMatchObject({
      folderId: null,
      seedNoteId: null,
      failCount: 0,
      lastFailedAt: null,
    });
    db.exec(`INSERT INTO "NoteOrganizeRun" ("trigger") VALUES ('manual')`);
    expect(db.query('SELECT * FROM "NoteOrganizeRun"').get()).toMatchObject({
      id: 1,
      status: 'running',
      deferredReasons: '{}',
      deferredCount: 0,
      finishedAt: null,
    });
  });

  it('drops a note’s records with the note, and keeps them when only the folder goes', () => {
    const db = fresh();
    db.exec(`INSERT INTO "NoteAutoOrganization" ("noteId","folderId","runId") VALUES ('n',5,1)`);
    db.exec(`INSERT INTO "NoteOrganizeCarryover" ("noteId","folderId","runId") VALUES ('n',5,1)`);
    db.exec('DELETE FROM "NoteFolder" WHERE id = 5');
    expect(count(db, 'NoteAutoOrganization')).toBe(1);
    db.exec(`DELETE FROM "Note" WHERE id = 'n'`);
    expect(count(db, 'NoteAutoOrganization')).toBe(0);
    expect(count(db, 'NoteOrganizeCarryover')).toBe(0);
  });
});

describe('the PostgreSQL init SQL declares the same', () => {
  it.each([
    '"organizeExempt" BOOLEAN NOT NULL DEFAULT false',
    'CREATE TABLE "NoteAutoOrganization"',
    'CREATE TABLE "NoteOrganizeRun"',
    'CREATE TABLE "NoteOrganizeCarryover"',
    '"NoteAutoOrganization_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "Note"("id") ON DELETE CASCADE',
    '"NoteOrganizeCarryover_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "Note"("id") ON DELETE CASCADE',
    'CREATE INDEX "NoteOrganizeRun_workspaceId_trigger_startedAt_idx"',
  ])('%s', (fragment) => {
    expect(POSTGRES_INIT_SQL).toContain(fragment);
  });
});
