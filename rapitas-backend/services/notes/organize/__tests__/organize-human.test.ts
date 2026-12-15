/**
 * organize-human.test
 *
 * nav78 §4.2 completion conditions 2 and 3 through the real routes and
 * services: a person's PUT/PATCH that changes a note's placement sets
 * organizeExempt and drops the organizer's records (a body-only save or the
 * same placement does not); deleting a folder (organizer-made or a person's),
 * a theme or a category exempts every note it sends to 未分類, in the same
 * transaction as the move — a delete that fails midway leaves neither. Later
 * runs leave those notes alone. organizeExempt is never taken from a client.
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

const { lineNote, lineNotes, organizeDb } =
  await import('../../../../tests/helpers/notes-organize-fixture');
const { request, json } = await import('../../../../tests/helpers/notes-stage1-seed');
const { organize, placements, folderNamed } = await import('./organize-test-harness');
const { notesRoutes } = await import('../../../../routes/memory/notes.routes');
const { noteFoldersRoutes } = await import('../../../../routes/memory/notes/note-folders.routes');
const { categoriesRoutes } = await import('../../../../routes/organization/categories');
const { deleteThemeWithNotes } = await import('../../placement/theme-delete');
const { saveNote } = await import('../../note-write');

const app = new Elysia().use(notesRoutes).use(noteFoldersRoutes).use(categoriesRoutes);
type Row = Record<string, unknown>;
const note = (id: string) => db.find('note', { id }) as Row;
const record = (id: string) => db.find('noteAutoOrganization', { noteId: id });

/** Folder 1「A」 a person made with A notes; G001..G003 unclassified (a new group). */
function seed(): Stage1Db {
  return organizeDb({
    folders: [
      { id: 1, name: 'A' },
      { id: 2, name: 'B' },
    ],
    notes: [
      ...lineNotes('A', 3, { prefix: 'HA', extra: { folderId: 1 } }),
      ...lineNotes('B', 3, { prefix: 'HB', offset: 3, extra: { folderId: 2 } }),
      lineNote('A101', 'A', 10),
      ...lineNotes('G', 3, { offset: 20 }),
    ],
  });
}

beforeEach(async () => {
  db = seed();
  await organize(db);
  // A101 went into the person's folder A; G001..G003 into a new「G系統」.
  expect(note('A101').folderId).toBe(1);
  expect(record('A101')).toBeDefined();
});

describe('2 a person’s move wins over the organizer', () => {
  it.each([
    ['another folder', { kind: 'folder', id: 2 }, 2],
    ['未分類', { kind: 'none' }, null],
  ])(
    'PATCH to %s exempts the note, drops its record, and the next run leaves it',
    async (_l, placement, folderId) => {
      db.rows('noteOrganizeCarryover').push({
        noteId: 'A101',
        workspaceId: null,
        failCount: 1,
        runId: 0,
      });
      const res = await request(app, '/notes/A101', json('PATCH', { placement }));
      expect(res.status).toBe(200);
      expect(note('A101')).toMatchObject({ folderId, organizeExempt: true });
      expect(record('A101')).toBeUndefined();
      expect(db.find('noteOrganizeCarryover', { noteId: 'A101' })).toBeUndefined();
      await organize(db);
      expect(note('A101')).toMatchObject({ folderId, organizeExempt: true });
    },
  );

  it('PUT with a new placement exempts too', async () => {
    const res = await request(
      app,
      '/notes/G001',
      json('PUT', { placement: { kind: 'folder', id: 1 } }),
    );
    expect(res.status).toBe(200);
    expect(note('G001')).toMatchObject({ folderId: 1, organizeExempt: true });
    expect(record('G001')).toBeUndefined();
  });

  it('a body-only save, or re-sending the same placement, does not exempt', async () => {
    await request(app, '/notes/A101', json('PATCH', { title: '新しい題' }));
    await request(app, '/notes/A101', json('PATCH', { placement: { kind: 'folder', id: 1 } }));
    expect(note('A101')).toMatchObject({ folderId: 1, organizeExempt: false });
    expect(record('A101')).toBeDefined();
  });

  it('refuses organizeExempt from a client write', async () => {
    await expect(
      saveNote(db.prisma as never, 'HA001', { title: 'x', organizeExempt: false } as never),
    ).rejects.toMatchObject({ code: 'server_only_field' });
    const res = await request(app, '/notes/HB001', json('PATCH', { organizeExempt: true }));
    expect([400, 422, 200]).toContain(res.status);
    expect(note('HB001').organizeExempt).toBe(false);
  });
});

describe('3 deletes that send notes to 未分類 exempt them, atomically', () => {
  it('an organizer-made folder', async () => {
    const g = folderNamed(db, 'G系統') as Row;
    const res = await request(app, `/note-folders/${g.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    for (const id of ['G001', 'G002', 'G003']) {
      expect(note(id)).toMatchObject({ folderId: null, organizeExempt: true });
      expect(record(id)).toBeUndefined();
    }
    const before = placements(db);
    const rerun = await organize(db);
    expect(rerun.moved).toEqual([]);
    expect(placements(db)).toEqual(before);
  });

  it('a person’s folder holding organizer-placed and person-placed notes', async () => {
    const res = await request(app, '/note-folders/1', { method: 'DELETE' });
    expect(res.status).toBe(200);
    for (const id of ['HA001', 'HA002', 'HA003', 'A101']) {
      expect(note(id)).toMatchObject({ folderId: null, organizeExempt: true });
    }
    expect(record('A101')).toBeUndefined();
    const rerun = await organize(db);
    expect(rerun.moved).toEqual([]);
  });

  it('a folder delete that fails midway leaves no move and no mark', async () => {
    const folders = db.prisma.noteFolder as Record<string, unknown>;
    const original = folders.deleteMany;
    folders.deleteMany = async () => {
      throw new Error('injected delete failure');
    };
    try {
      await request(app, '/note-folders/1', { method: 'DELETE' }).catch(() => undefined);
    } finally {
      folders.deleteMany = original;
    }
    expect(note('A101')).toMatchObject({ folderId: 1, organizeExempt: false });
    expect(note('HA001')).toMatchObject({ folderId: 1, organizeExempt: false });
    expect(record('A101')).toBeDefined();
  });

  it('a theme: notes sent to 未分類 are exempted, notes sent to its category are not', async () => {
    db.rows('category').push({ id: 7, name: 'c', workspaceId: null });
    db.rows('theme').push({ id: 70, name: 'no category', categoryId: null, workspaceId: null });
    db.rows('theme').push({ id: 71, name: 'in category', categoryId: 7, workspaceId: null });
    note('HB001').folderId = null;
    note('HB001').themeId = 70;
    note('HB002').folderId = null;
    note('HB002').themeId = 71;
    await deleteThemeWithNotes(db.prisma as never, 70, null);
    await deleteThemeWithNotes(db.prisma as never, 71, null);
    expect(note('HB001')).toMatchObject({ themeId: null, categoryId: null, organizeExempt: true });
    expect(note('HB002')).toMatchObject({ themeId: null, categoryId: 7, organizeExempt: false });
  });

  it('a theme delete that fails midway leaves no move and no mark', async () => {
    db.rows('theme').push({ id: 70, name: 't', categoryId: null, workspaceId: null });
    note('HB001').folderId = null;
    note('HB001').themeId = 70;
    const themes = db.prisma.theme as Record<string, unknown>;
    const original = themes.deleteMany;
    themes.deleteMany = async () => {
      throw new Error('injected delete failure');
    };
    try {
      await expect(deleteThemeWithNotes(db.prisma as never, 70, null)).rejects.toThrow();
    } finally {
      themes.deleteMany = original;
    }
    expect(note('HB001')).toMatchObject({ themeId: 70, organizeExempt: false });
  });

  it('a category: its notes move to 未分類 explicitly, exempted, and stay there', async () => {
    db.rows('category').push({ id: 7, name: 'c', workspaceId: null });
    note('HB001').folderId = null;
    note('HB001').categoryId = 7;
    const res = await request(app, '/categories/7', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(db.find('category', { id: 7 })).toBeUndefined();
    expect(note('HB001')).toMatchObject({ categoryId: null, folderId: null, organizeExempt: true });
    const rerun = await organize(db);
    expect(rerun.moved.map((m) => m.noteId)).not.toContain('HB001');
    expect(note('HB001').folderId).toBeNull();
  });

  it('a category delete that fails midway leaves no move and no mark', async () => {
    db.rows('category').push({ id: 7, name: 'c', workspaceId: null });
    note('HB001').folderId = null;
    note('HB001').categoryId = 7;
    const categories = db.prisma.category as Record<string, unknown>;
    const original = categories.deleteMany;
    categories.deleteMany = async () => {
      throw new Error('injected delete failure');
    };
    try {
      await request(app, '/categories/7', { method: 'DELETE' }).catch(() => undefined);
    } finally {
      categories.deleteMany = original;
    }
    expect(db.find('category', { id: 7 })).toBeDefined();
    expect(note('HB001')).toMatchObject({ categoryId: 7, organizeExempt: false });
  });
});
