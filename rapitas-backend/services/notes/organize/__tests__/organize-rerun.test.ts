/**
 * organize-rerun.test
 *
 * nav78 §4.2 completion conditions 5 (re-runs) and 9 (updatedAt / version),
 * with the §4.2 fixed data: a folder made in one run is only evaluated as a
 * destination in the next; placements the organizer made stay put while they
 * still fit; an unchanged workspace re-runs to 0 moves / 0 folders /
 * succeeded with identical placements and folders; an organizer move leaves
 * updatedAt and version as they were.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { Stage1Db } from '../../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));

const { lineNote, lineTitle, lineBody, organizeDb } =
  await import('../../../../tests/helpers/notes-organize-fixture');
const { SimilarityCache, buildSimilarityModel, folderFit, noteFeatures } =
  await import('../classify');
const { ORGANIZE_THRESHOLD } = await import('../organize-config');
const { organize, lastRun, reasons, placements, inFolder, folderNamed } =
  await import('./organize-test-harness');

type Row = Record<string, unknown>;

function seed5a(): Stage1Db {
  const toX = lineTitle('X') + lineBody('X');
  const toG = lineTitle('G') + lineBody('G');
  return organizeDb({
    notes: [
      lineNote('G1', 'G', 0),
      lineNote('G2', 'G', 1, {}, toX),
      lineNote('G3', 'G', 2, {}, toX),
      lineNote('X1', 'X', 3, {}, toG),
    ],
  });
}

beforeEach(() => {
  db = seed5a();
});

describe('5(a) a folder made in a run is evaluated as a destination in the next run', () => {
  it('confirms the premises: fit(X1, {G1,G2,G3}) = 2/3 ≥ θ', () => {
    const feats = db
      .rows('note')
      .map((n) => noteFeatures(n as { id: string; title: string; content: string }));
    const cache = new SimilarityCache(buildSimilarityModel(feats));
    const f = (id: string) => feats.find((x) => x.id === id)!;
    expect(cache.sim(f('G1'), f('X1'))).toBe(0);
    const fit = folderFit(f('X1'), [f('G1'), f('G2'), f('G3')], cache)!;
    expect(fit).toBeCloseTo(2 / 3, 10);
    expect(fit).toBeGreaterThanOrEqual(ORGANIZE_THRESHOLD);
  });

  it('moves G1..G3 into a new folder, then X1 into it on the second run', async () => {
    const first = await organize(db);
    const folder = folderNamed(db, 'G系統') as Row;
    expect(folder).toBeDefined();
    expect(inFolder(db, folder.id as number)).toEqual(['G1', 'G2', 'G3']);
    expect(first.status).toBe('succeeded');
    expect(first.createdFolders).toEqual([{ id: folder.id, name: 'G系統' }]);
    expect(first.moved.map((m) => m.noteId)).toEqual(['G1', 'G2', 'G3']);
    expect(lastRun(db)).toMatchObject({
      movedCount: 3,
      createdFolders: 1,
      deferredCount: 0,
      status: 'succeeded',
    });
    expect(db.find('note', { id: 'X1' })?.folderId).toBeNull();

    const beforeSecond = placements(db);
    const second = await organize(db);
    expect(second.moved).toEqual([{ noteId: 'X1', title: lineTitle('X'), folderName: 'G系統' }]);
    expect(lastRun(db)).toMatchObject({ movedCount: 1, createdFolders: 0, status: 'succeeded' });
    // 5(b): what the organizer placed earlier stays.
    for (const id of ['G1', 'G2', 'G3']) expect(placements(db)[id]).toEqual(beforeSecond[id]);
  });

  it('5(c) runs 3 and 4 move nothing and change nothing', async () => {
    await organize(db);
    await organize(db);
    const third = await organize(db);
    expect(third).toMatchObject({ status: 'succeeded', moved: [], createdFolders: [] });
    expect(lastRun(db)).toMatchObject({ movedCount: 0, createdFolders: 0, status: 'succeeded' });

    const places = placements(db);
    const folders = db.rows('noteFolder').map((f) => ({ ...f }));
    const fourth = await organize(db);
    expect(fourth).toMatchObject({ status: 'succeeded', moved: [], createdFolders: [] });
    expect(lastRun(db)).toMatchObject({ movedCount: 0, createdFolders: 0, status: 'succeeded' });
    expect(placements(db)).toEqual(places);
    expect(db.rows('noteFolder')).toEqual(folders);
    expect(reasons(lastRun(db))).toEqual({});
  });
});

describe('9 an organizer move leaves updatedAt and version untouched', () => {
  it('keeps both columns of every moved note', async () => {
    const before = new Map(
      db.rows('note').map((n) => [n.id, { updatedAt: n.updatedAt, version: n.version }]),
    );
    await organize(db);
    await organize(db);
    const moved = db.rows('note').filter((n) => n.folderId !== null);
    expect(moved.map((n) => n.id).sort()).toEqual(['G1', 'G2', 'G3', 'X1']);
    for (const n of moved) {
      expect({ updatedAt: n.updatedAt, version: n.version }).toEqual(before.get(n.id)!);
    }
  });

  it('keeps a version-NULL row conditionally writable by its read updatedAt afterwards', async () => {
    (db.find('note', { id: 'G1' }) as Row).version = null;
    const readAt = db.find('note', { id: 'G1' })?.updatedAt;
    await organize(db);
    expect(db.find('note', { id: 'G1' })?.folderId).not.toBeNull();
    const hit = await (
      db.prisma.note as { updateMany: (a: Row) => Promise<{ count: number }> }
    ).updateMany({ where: { id: 'G1', version: null, updatedAt: readAt }, data: { title: 'x' } });
    expect(hit.count).toBe(1);
  });
});

describe('the placement record', () => {
  it('records each organizer move with its folder and run, marking a created folder', async () => {
    const result = await organize(db);
    const folderId = result.createdFolders[0].id;
    const records = db.rows('noteAutoOrganization');
    expect(records.map((r) => r.noteId).sort()).toEqual(['G1', 'G2', 'G3']);
    for (const r of records) {
      expect(r).toMatchObject({ folderId, folderCreated: true, runId: result.runId });
    }
    await organize(db);
    expect(db.find('noteAutoOrganization', { noteId: 'X1' })).toMatchObject({
      folderId,
      folderCreated: false,
    });
  });
});
