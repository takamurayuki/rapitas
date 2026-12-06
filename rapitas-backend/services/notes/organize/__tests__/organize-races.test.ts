/**
 * organize-races.test
 *
 * The folder organizer's own writes when another writer gets in between a
 * check and the write that relies on it (review stage2-A fix 1), reproduced by
 * replacing the write layer:
 *
 * - §3.1 condition 8 is enforced inside the move's transaction: a placement
 *   record that changed after the run read it makes the move a skip.
 * - §3.5 後始末: a note a person puts in a new folder between the emptiness
 *   check and the delete keeps the folder (the FK's SetNull never sends it
 *   to 未分類).
 * - §3.5 冪等性: a new folder only stays when at least MIN_GROUP_SIZE notes
 *   actually moved into it; a seed-only folder is removed and the seed goes
 *   back to 未分類 with its record.
 * - §3.3 同名の扱い: an exception while re-checking the taken name's folder
 *   fails that group only; the run record is still finished.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock } from 'bun:test';
import type { Stage1Db } from '../../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));

const { lineNote, lineNotes, organizeDb, fixedNamer } =
  await import('../../../../tests/helpers/notes-organize-fixture');
const { organize, lastRun, reasons, inFolder, folderNamed, hookedDb } =
  await import('./organize-test-harness');

type Row = Record<string, unknown>;
const note = (id: string) => db.find('note', { id }) as Row;
const record = (id: string) => db.find('noteAutoOrganization', { noteId: id }) as Row | undefined;
/** Another writer's committed change to one row (survives this run's rollbacks). */
const commit = (table: 'note' | 'noteAutoOrganization', match: Row, cols: Row) =>
  db.concurrently((rows) => {
    const hit = rows(table).find((r) => Object.entries(match).every(([k, v]) => r[k] === v));
    if (hit) Object.assign(hit, cols);
  });
const isMove = (args: Row) =>
  typeof (args.where as Row).id === 'string' && 'folderId' in (args.data as Row);

/** A900 (line A) sits in folder 1 by the organizer among B notes; folder 2 holds A notes. */
function reassignWorld(): Stage1Db {
  return organizeDb({
    folders: [
      { id: 1, name: 'B' },
      { id: 2, name: 'A' },
    ],
    notes: [
      ...lineNotes('B', 3, { prefix: 'HB', extra: { folderId: 1 } }),
      ...lineNotes('A', 3, { prefix: 'HA', offset: 3, extra: { folderId: 2 } }),
      lineNote('A900', 'A', 9, { folderId: 1 }),
    ],
    extra: { noteAutoOrganization: [{ noteId: 'A900', folderId: 1, runId: 0 }] },
  });
}

describe('A1 condition 8 is enforced by the move itself', () => {
  it('moves A900 to the A folder when nothing interferes', async () => {
    db = reassignWorld();
    await organize(db);
    expect(note('A900').folderId).toBe(2);
    expect(record('A900')).toMatchObject({ folderId: 2 });
  });

  it('skips when the record changed between the read and the note write', async () => {
    db = reassignWorld();
    const view = hookedDb(db, {
      note: {
        async updateMany(args, next) {
          if (isMove(args) && (args.where as Row).id === 'A900') {
            commit('noteAutoOrganization', { noteId: 'A900' }, { folderId: 99 });
          }
          return next(args);
        },
      },
    });
    await organize(view);
    expect(note('A900').folderId).toBe(1);
    expect(record('A900')).toMatchObject({ folderId: 99 });
    expect(lastRun(db)).toMatchObject({ movedCount: 0, skippedCount: 1, status: 'partial' });
  });

  it('skips and rolls the move back when the record changes before it is rewritten', async () => {
    db = reassignWorld();
    const view = hookedDb(db, {
      noteAutoOrganization: {
        async updateMany(args, next) {
          if ((args.where as Row).noteId === 'A900') {
            commit('noteAutoOrganization', { noteId: 'A900' }, { folderId: 99 });
          }
          return next(args);
        },
      },
    });
    await organize(view);
    expect(note('A900').folderId).toBe(1);
    expect(record('A900')).toMatchObject({ folderId: 99 });
    expect(lastRun(db)).toMatchObject({ movedCount: 0, skippedCount: 1 });
  });
});

describe('A2 a note put in a new folder during its clean-up keeps the folder', () => {
  it('does not delete the folder or send the person’s note to 未分類', async () => {
    db = organizeDb({
      notes: [...lineNotes('G', 5), lineNote('P1', 'B', 50, { organizeExempt: true })],
    });
    const view = hookedDb(db, {
      note: {
        async updateMany(args, next) {
          if (isMove(args) && (args.data as Row).folderId !== null) throw new Error('injected');
          return next(args);
        },
      },
      noteFolder: {
        async deleteMany(args, next) {
          // A person files P1 into the folder after the emptiness check.
          commit('note', { id: 'P1' }, { folderId: (args.where as Row).id });
          return next(args);
        },
      },
    });
    const result = await organize(view);
    const g = folderNamed(db, 'G系統') as Row;
    expect(g).toBeDefined();
    expect(note('P1')).toMatchObject({ folderId: g.id, organizeExempt: true });
    expect(result.createdFolders).toEqual([{ id: g.id, name: 'G系統' }]);
  });

  it('keeps the folder while a note of another workspace points at it (fix2 A2)', async () => {
    // The FK is folderId alone, so a note of another partition can reference
    // the folder; deleting it would SetNull that note into its 未分類.
    db = organizeDb({
      notes: [...lineNotes('G', 3), lineNote('W1', 'B', 50, { workspaceId: 2 })],
    });
    const view = hookedDb(db, {
      noteFolder: {
        async create(args, next) {
          const created = (await next(args)) as Row;
          commit('note', { id: 'W1' }, { folderId: created.id });
          return created;
        },
      },
      note: {
        async updateMany(args, next) {
          const id = (args.where as Row).id;
          if (isMove(args) && (id === 'G002' || id === 'G003')) throw new Error('injected');
          return next(args);
        },
      },
    });
    const result = await organize(view);
    const g = folderNamed(db, 'G系統') as Row;
    expect(g).toBeDefined();
    expect(note('W1')).toMatchObject({ folderId: g.id, workspaceId: 2 });
    // Nothing was undone: the seed stays where it was written.
    expect(note('G001').folderId).toBe(g.id);
    expect(result.createdFolders).toEqual([{ id: g.id, name: 'G系統' }]);
    expect(result.moved.map((m) => m.noteId)).toEqual(['G001']);
  });
});

describe('A3 the seed goes back only while it is still the organizer’s to move (fix2)', () => {
  it('keeps a seed linked to a task after its move, and keeps its folder', async () => {
    db = organizeDb({ notes: lineNotes('G', 3) });
    const view = hookedDb(db, {
      note: {
        async updateMany(args, next) {
          const id = (args.where as Row).id;
          if (isMove(args) && id === 'G002') {
            // A person links the moved seed to a task before the clean-up.
            db.concurrently((rows) =>
              rows('noteTaskLink').push({
                id: 900,
                noteId: 'G001',
                taskId: 1,
                meta: null,
                workspaceId: null,
              }),
            );
          }
          if (isMove(args) && (id === 'G002' || id === 'G003')) throw new Error('injected');
          return next(args);
        },
      },
    });
    const result = await organize(view);
    const g = folderNamed(db, 'G系統') as Row;
    expect(g).toBeDefined();
    expect(note('G001').folderId).toBe(g.id);
    expect(record('G001')).toMatchObject({ folderId: g.id });
    expect(result.moved.map((m) => m.noteId)).toEqual(['G001']);
    expect(result.createdFolders).toEqual([{ id: g.id, name: 'G系統' }]);
    expect(lastRun(db)).toMatchObject({ movedCount: 1, createdFolders: 1, failedCount: 2 });
  });
});

describe('A3 a new folder only stays when two notes really moved in', () => {
  it('removes a seed-only folder and puts the seed back with its record gone', async () => {
    db = organizeDb({ notes: lineNotes('G', 3) });
    const before = { ...note('G001') };
    const view = hookedDb(db, {
      note: {
        async updateMany(args, next) {
          const id = (args.where as Row).id;
          if (isMove(args) && (id === 'G002' || id === 'G003')) throw new Error('injected');
          return next(args);
        },
      },
    });
    const result = await organize(view);
    expect(db.rows('noteFolder')).toHaveLength(0);
    expect(note('G001')).toMatchObject({ folderId: null, organizeExempt: false });
    expect(note('G001').updatedAt).toEqual(before.updatedAt);
    expect(note('G001').version).toBe(before.version);
    expect(record('G001')).toBeUndefined();
    expect(result.moved).toEqual([]);
    expect(result.createdFolders).toEqual([]);
    expect(lastRun(db)).toMatchObject({
      movedCount: 0,
      createdFolders: 0,
      failedCount: 2,
      status: 'partial',
    });
    // NOTE: the put-back seed is not a carry-over (§3.5: a carry-over is a move
    // that was not written; this one was written and then undone), so it is in
    // no deferred reason and not in deferredCount (fix2 notes).
    expect(reasons(lastRun(db))).toEqual({});
    expect(lastRun(db).deferredCount).toBe(0);
    expect(result.deferredCount).toBe(0);
    expect(result.deferredReasons).toEqual({});

    // With the failures gone, the next run forms the group again.
    await organize(db);
    const g = folderNamed(db, 'G系統') as Row;
    expect(inFolder(db, g.id as number)).toEqual(['G001', 'G002', 'G003']);
  });

  it('does not pass the other notes’ reason on to the put-back seed (fix2)', async () => {
    // G002–G011 fail in a row (10 history-free failures) → abort; G012 is aborted.
    db = organizeDb({ notes: lineNotes('G', 12) });
    const failing = new Set(lineNotes('G', 10, { from: 2 }).map((n) => n.id as string));
    const view = hookedDb(db, {
      note: {
        async updateMany(args, next) {
          if (isMove(args) && failing.has((args.where as Row).id as string)) {
            throw new Error('injected');
          }
          return next(args);
        },
      },
    });
    const result = await organize(view);
    expect(db.rows('noteFolder')).toHaveLength(0);
    expect(note('G001').folderId).toBeNull();
    expect(result).toMatchObject({ status: 'failed', failedCount: 10, deferredCount: 1 });
    expect(result.deferredReasons).toEqual({ aborted: 1 });
    expect(lastRun(db)).toMatchObject({ movedCount: 0, createdFolders: 0, deferredCount: 1 });
    expect(reasons(lastRun(db))).toEqual({ aborted: 1 });
  });

  it('keeps a folder two notes moved into', async () => {
    db = organizeDb({ notes: lineNotes('G', 3) });
    const view = hookedDb(db, {
      note: {
        async updateMany(args, next) {
          if (isMove(args) && (args.where as Row).id === 'G003') throw new Error('injected');
          return next(args);
        },
      },
    });
    const result = await organize(view);
    const g = folderNamed(db, 'G系統') as Row;
    expect(inFolder(db, g.id as number)).toEqual(['G001', 'G002']);
    expect(result.createdFolders).toHaveLength(1);
    expect(lastRun(db)).toMatchObject({ movedCount: 2, createdFolders: 1, failedCount: 1 });
  });
});

describe('A5 an exception after a name conflict fails only that group', () => {
  it('finishes the run record and leaves nothing running', async () => {
    db = organizeDb({
      folders: [{ id: 1, name: 'A' }],
      notes: [
        ...lineNotes('A', 3, { prefix: 'HA', extra: { folderId: 1 } }),
        ...lineNotes('G', 3, { offset: 10 }),
      ],
    });
    const view = hookedDb(db, {
      noteFolder: {
        async findFirst(args, next) {
          // runNameConflict reads the taken folder with its name; that read fails.
          if ((args.select as Row | undefined)?.name) throw new Error('injected read failure');
          return next(args);
        },
      },
    });
    const result = await organize(view, { nameFolder: fixedNamer({ G: 'A' }) });
    expect(result.status).toBe('partial');
    const run = lastRun(db);
    expect(run.status).toBe('partial');
    expect(run.finishedAt).toBeInstanceOf(Date);
    expect(reasons(run)).toEqual({ name_conflict: 3 });
    expect(run.errorSummary).toContain('group_failed');
    expect(inFolder(db, 1)).toEqual(['HA001', 'HA002', 'HA003']);
  });
});
