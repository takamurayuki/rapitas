/**
 * organize-failures.test
 *
 * nav78 §4.2 completion conditions 7 (failure handling) and 8 (empty folder
 * clean-up), with the §4.2 fixed data and note writes made to throw through
 * a wrapped database (the test replaces the write layer, as the stage-1
 * re-check tests do): one failure does not undo the rest; notes that keep
 * failing move to the second half, are capped, held, and released by an edit
 * or after seven days; a failed seed stops its group and its empty folder is
 * removed with no carry-over left pointing at it.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';
import type { Stage1Db } from '../../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));

const { lineNotes, organizeDb } = await import('../../../../tests/helpers/notes-organize-fixture');
const { request, json } = await import('../../../../tests/helpers/notes-stage1-seed');
const { organize, lastRun, reasons, inFolder, folderNamed, failingWrites } =
  await import('./organize-test-harness');
const { HOLD_MS } = await import('../organize-config');
const { notesRoutes } = await import('../../../../routes/memory/notes.routes');

const app = new Elysia().use(notesRoutes);
type Row = Record<string, unknown>;
const ids = (prefix: string, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${String(from + i).padStart(3, '0')}`);
const inRange = (from: number, to: number) => (id: string) => ids('A', from, to).includes(id);
const carry = (id: string) => db.find('noteOrganizeCarryover', { noteId: id }) as Row | undefined;

/** Folder A (three A notes a person put there) and unclassified A001..A030. */
const seedA30 = (extra: Partial<Record<string, Row[]>> = {}) =>
  organizeDb({
    folders: [{ id: 1, name: 'A' }],
    notes: [
      ...lineNotes('A', 3, { prefix: 'HA', extra: { folderId: 1 } }),
      ...lineNotes('A', 30, { offset: 10 }),
    ],
    extra,
  });

describe('7(a) one failure is counted and undoes nothing', () => {
  beforeEach(() => {
    db = organizeDb({
      folders: [
        { id: 1, name: 'A' },
        { id: 2, name: 'B' },
      ],
      notes: [
        ...lineNotes('A', 3, { prefix: 'HA', extra: { folderId: 1 } }),
        ...lineNotes('B', 3, { prefix: 'HB', offset: 3, extra: { folderId: 2 } }),
        ...lineNotes('A', 30, { offset: 10 }),
        ...lineNotes('B', 20, { offset: 40 }),
        ...lineNotes('G', 100, { offset: 60 }),
      ],
    });
  });

  it('fails A005 alone and still fills the budget', async () => {
    const result = await organize(failingWrites(db, (id) => id === 'A005'));
    const g = folderNamed(db, 'G系統') as Row;
    expect(result.failedCount).toBe(1);
    expect(inFolder(db, 1)).toHaveLength(3 + 29);
    expect(inFolder(db, 2)).toHaveLength(3 + 20);
    expect(inFolder(db, g.id as number)).toEqual(ids('G', 1, 51));
    expect(lastRun(db)).toMatchObject({ movedCount: 100, failedCount: 1, status: 'partial' });
    expect(reasons(lastRun(db))).toEqual({ move_cap: 49 });
    expect(db.find('note', { id: 'A005' })?.folderId).toBeNull();
    expect(carry('A005')).toMatchObject({ failCount: 1, folderId: null });
  });
});

describe('7(b) a note that keeps failing never blocks the rest', () => {
  beforeEach(() => {
    db = seedA30();
  });

  it('aborts, moves the rest next time, holds, and releases on edit or after 7 days', async () => {
    const t0 = Date.parse('2026-12-01T00:00:00Z');
    const at = (h: number) => () => new Date(t0 + h * 3_600_000);
    const failing = failingWrites(db, inRange(1, 10));

    const first = await organize(failing, { now: at(1) });
    expect(lastRun(db)).toMatchObject({ status: 'failed', failedCount: 10, movedCount: 0 });
    // The answer says why it stopped, as the record does (fix2 C1).
    expect(first.errorSummary).toBe(lastRun(db).errorSummary as string);
    expect(reasons(lastRun(db))).toEqual({ aborted: 20 });
    expect(lastRun(db).errorSummary).toContain('aborted_after_consecutive_failures');

    await organize(failing, { now: at(2) });
    expect(lastRun(db)).toMatchObject({ status: 'partial', movedCount: 20, failedCount: 10 });
    expect(inFolder(db, 1)).toEqual([...ids('A', 11, 30), 'HA001', 'HA002', 'HA003'].sort());

    await organize(failing, { now: at(3) });
    expect(lastRun(db)).toMatchObject({ status: 'partial', movedCount: 0, failedCount: 10 });
    expect(carry('A001')).toMatchObject({ failCount: 3 });

    await organize(failing, { now: at(4) });
    expect(lastRun(db)).toMatchObject({ status: 'partial', failedCount: 0, movedCount: 0 });
    expect(reasons(lastRun(db))).toEqual({ failure_held: 10 });

    // Injection off; A001's body is edited past the shared 600 characters.
    const a001 = db.find('note', { id: 'A001' }) as Row;
    const edit = await request(
      app,
      '/notes/A001',
      json('PATCH', { content: `${a001.content as string}追記` }),
    );
    expect(edit.status).toBe(200);
    await organize(db, { now: at(5) });
    expect(lastRun(db)).toMatchObject({ movedCount: 1 });
    expect(reasons(lastRun(db))).toEqual({ failure_held: 9 });
    expect(db.find('note', { id: 'A001' })?.folderId).toBe(1);

    const lastFailure = new Date(carry('A002')!.lastFailedAt as Date).getTime();
    await organize(db, { now: () => new Date(lastFailure + HOLD_MS + 60_000) });
    expect(lastRun(db)).toMatchObject({ movedCount: 9, status: 'succeeded' });
    expect(db.rows('noteOrganizeCarryover')).toHaveLength(0);
  });
});

describe('7(c) the second half tries at most 20', () => {
  it('moves A026–A030 first, tries A001–A020, leaves A021–A025 for later', async () => {
    db = seedA30({
      noteOrganizeCarryover: ids('A', 1, 25).map((noteId) => ({ noteId, failCount: 1, runId: 0 })),
    });
    await organize(failingWrites(db, inRange(1, 25)));
    expect(lastRun(db)).toMatchObject({ movedCount: 5, failedCount: 20, status: 'partial' });
    expect(reasons(lastRun(db))).toEqual({ retry_cap: 5 });
    expect(inFolder(db, 1)).toEqual([...ids('A', 26, 30), 'HA001', 'HA002', 'HA003'].sort());
    expect(carry('A001')).toMatchObject({ failCount: 2 });
    expect(carry('A021')).toMatchObject({ failCount: 1 });
  });
});

describe('7(d) a failed seed stops its group', () => {
  beforeEach(() => {
    db = organizeDb({ notes: lineNotes('G', 150) });
  });

  it('removes the empty folder, then seeds from G002 and moves G001 last', async () => {
    await organize(failingWrites(db, (id) => id === 'G001'));
    expect(lastRun(db)).toMatchObject({
      movedCount: 0,
      failedCount: 1,
      createdFolders: 0,
      status: 'partial',
    });
    expect(reasons(lastRun(db))).toEqual({ seed_failed: 149 });
    expect(db.rows('noteFolder')).toHaveLength(0);
    expect(carry('G001')).toMatchObject({ failCount: 1, folderId: null });

    await organize(db);
    const g = folderNamed(db, 'G系統') as Row;
    expect(inFolder(db, g.id as number)).toEqual(ids('G', 2, 101));
    expect(lastRun(db)).toMatchObject({ movedCount: 100, createdFolders: 1 });
    expect(reasons(lastRun(db))).toEqual({ move_cap: 50 });
    expect(carry('G001')).toMatchObject({ folderId: g.id, seedNoteId: 'G002', failCount: 1 });

    await organize(db);
    expect(inFolder(db, g.id as number)).toEqual(ids('G', 1, 150));
    expect(lastRun(db)).toMatchObject({ movedCount: 50, status: 'succeeded' });
  });

  it('treats a seed whose condition broke (skip) like a failure for the seed order', async () => {
    const inner = db.prisma.note as { updateMany: (a: Row) => Promise<{ count: number }> };
    const view = failingWrites(db, () => false) as unknown as Record<string, unknown>;
    view.note = {
      ...(view.note as object),
      async updateMany(args: Row) {
        // A person edits G001 between the run's read and its write.
        if ((args.where as Row).id === 'G001')
          (db.find('note', { id: 'G001' }) as Row).updatedAt = new Date();
        return inner.updateMany(args);
      },
    };
    await organize(view as never);
    expect(lastRun(db)).toMatchObject({ movedCount: 0, skippedCount: 1, createdFolders: 0 });
    expect(reasons(lastRun(db))).toEqual({ seed_failed: 149 });
    expect(carry('G001')).toMatchObject({ failCount: 1 });
  });
});

describe('8 an empty folder this run made is removed', () => {
  it('leaves no folder and no carry-over bound for it when every move fails', async () => {
    db = organizeDb({ notes: lineNotes('G', 5) });
    const result = await organize(failingWrites(db, () => true));
    expect(result.createdFolders).toEqual([]);
    expect(db.rows('noteFolder')).toHaveLength(0);
    expect(lastRun(db)).toMatchObject({ createdFolders: 0, failedCount: 1, status: 'partial' });
    expect(db.rows('noteOrganizeCarryover').filter((c) => c.folderId !== null)).toHaveLength(0);
  });
});
