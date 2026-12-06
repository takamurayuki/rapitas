/**
 * organize-caps.test
 *
 * nav78 §4.2 completion condition 6 (move budget and split continuation),
 * with the §4.2 fixed data: 150 mixed notes fill the 100-move budget and the
 * rest of the started group continues into the SAME folder next run; a
 * 150-note group becomes one folder over two runs; a person moving the seed
 * out, or deleting the folder, cancels the continuation.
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
const { SimilarityCache, buildSimilarityModel, folderFit, noteFeatures } =
  await import('../classify');
const { organize, lastRun, reasons, inFolder, folderNamed } =
  await import('./organize-test-harness');
const { notesRoutes } = await import('../../../../routes/memory/notes.routes');
const { noteFoldersRoutes } = await import('../../../../routes/memory/notes/note-folders.routes');

const app = new Elysia().use(notesRoutes).use(noteFoldersRoutes);
type Row = Record<string, unknown>;
const ids = (prefix: string, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${String(from + i).padStart(3, '0')}`);

/** 6(a): human folders A (3 A notes) and B (3 B notes); unclassified A×30, B×20, G×100. */
function seedMixed(): Stage1Db {
  return organizeDb({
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
}

/** 6(b): G001..G150 only. */
const seedG150 = () => organizeDb({ notes: lineNotes('G', 150) });

describe('6(a) a budget-split group continues into the same folder', () => {
  beforeEach(() => {
    db = seedMixed();
  });

  it('confirms the premises: A notes fit folder A at 1.0 and folder B at 0', () => {
    const feats = db
      .rows('note')
      .map((n) => noteFeatures(n as { id: string; title: string; content: string }));
    const cache = new SimilarityCache(buildSimilarityModel(feats));
    const f = (id: string) => feats.find((x) => x.id === id)!;
    const folderA = ['HA001', 'HA002', 'HA003'].map(f);
    const folderB = ['HB001', 'HB002', 'HB003'].map(f);
    expect(folderFit(f('A001'), folderA, cache)).toBe(1);
    expect(folderFit(f('A001'), folderB, cache)).toBe(0);
    expect(folderFit(f('G001'), folderA, cache)).toBe(0);
    expect(cache.sim(f('G001'), f('G100'))).toBe(1);
  });

  it('runs 1–3 as the design states', async () => {
    const first = await organize(db);
    const g = folderNamed(db, 'G系統') as Row;
    expect(inFolder(db, 1)).toEqual([...ids('A', 1, 30), 'HA001', 'HA002', 'HA003'].sort());
    expect(inFolder(db, 2)).toEqual([...ids('B', 1, 20), 'HB001', 'HB002', 'HB003'].sort());
    expect(inFolder(db, g.id as number)).toEqual(ids('G', 1, 50));
    expect(first.status).toBe('partial');
    expect(lastRun(db)).toMatchObject({
      movedCount: 100,
      createdFolders: 1,
      deferredCount: 50,
      status: 'partial',
    });
    expect(reasons(lastRun(db))).toEqual({ move_cap: 50 });
    const carry = db.rows('noteOrganizeCarryover');
    expect(carry.map((c) => c.noteId).sort()).toEqual(ids('G', 51, 100));
    for (const c of carry) expect(c).toMatchObject({ folderId: g.id, seedNoteId: 'G001' });

    const folderCount = db.rows('noteFolder').length;
    await organize(db);
    expect(inFolder(db, g.id as number)).toEqual(ids('G', 1, 100));
    expect(lastRun(db)).toMatchObject({
      movedCount: 50,
      createdFolders: 0,
      deferredCount: 0,
      status: 'succeeded',
    });
    expect(db.rows('noteOrganizeCarryover')).toHaveLength(0);
    expect(db.rows('noteFolder')).toHaveLength(folderCount);

    await organize(db);
    expect(lastRun(db)).toMatchObject({ movedCount: 0, createdFolders: 0, status: 'succeeded' });
  });
});

describe('6(b) a group over 100 notes becomes one folder over two runs', () => {
  beforeEach(() => {
    db = seedG150();
  });

  it('moves G001–G100, then G101–G150 into the same folder', async () => {
    await organize(db);
    const g = folderNamed(db, 'G系統') as Row;
    expect(inFolder(db, g.id as number)).toEqual(ids('G', 1, 100));
    expect(lastRun(db)).toMatchObject({ movedCount: 100, createdFolders: 1, status: 'partial' });
    expect(reasons(lastRun(db))).toEqual({ move_cap: 50 });

    await organize(db);
    expect(inFolder(db, g.id as number)).toEqual(ids('G', 1, 150));
    expect(lastRun(db)).toMatchObject({ movedCount: 50, createdFolders: 0, status: 'succeeded' });
    expect(db.rows('noteFolder')).toHaveLength(1);
  });
});

describe('6(c) a person cancels the continuation', () => {
  beforeEach(() => {
    db = seedG150();
  });

  it('seed moved back to 未分類: the rest joins the folder as an ordinary assignment', async () => {
    await organize(db);
    const g = folderNamed(db, 'G系統') as Row;
    const put = await request(app, '/notes/G001', json('PATCH', { placement: { kind: 'none' } }));
    expect(put.status).toBe(200);
    expect(db.find('note', { id: 'G001' })).toMatchObject({ folderId: null, organizeExempt: true });

    const second = await organize(db);
    expect(second.moved).toHaveLength(50);
    expect(lastRun(db)).toMatchObject({ movedCount: 50, createdFolders: 0 });
    expect(inFolder(db, g.id as number)).toEqual(ids('G', 2, 150));
    expect(db.find('note', { id: 'G001' })?.folderId).toBeNull();
    expect(db.rows('noteOrganizeCarryover')).toHaveLength(0);
  });

  it('folder deleted: its carry-overs go with it and the rest forms a new folder', async () => {
    await organize(db);
    const g = folderNamed(db, 'G系統') as Row;
    const del = await request(app, `/note-folders/${g.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(db.rows('noteOrganizeCarryover')).toHaveLength(0);

    await organize(db);
    const fresh = folderNamed(db, 'G系統') as Row;
    expect(fresh.id).not.toBe(g.id);
    expect(inFolder(db, fresh.id as number)).toEqual(ids('G', 101, 150));
    for (const id of ids('G', 1, 100)) {
      expect(db.find('note', { id })).toMatchObject({ folderId: null, organizeExempt: true });
    }
  });
});
