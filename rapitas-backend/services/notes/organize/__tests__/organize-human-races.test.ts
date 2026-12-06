/**
 * organize-human-races.test
 *
 * nav78 §3.2 人の操作との連動 when the folder organizer (or any other writer)
 * gets in between a person's read and write (review stage2-B fix 1),
 * reproduced by replacing the write layer the routes use:
 *
 * - saveNote with a placement re-checks the placement it read: a note the
 *   organizer filed meanwhile is re-read, so re-sending 未分類 exempts it and
 *   drops the organizer's record.
 * - Folder / category / theme deletes drop the organizer's records of exactly
 *   the notes they moved, and a note that enters the folder, category or
 *   theme after the move is moved (and exempted) too — never left to the FK's
 *   SetNull.
 * - A person's folder delete removes every carry-over row bound for that
 *   folder, failure history or not.
 * - A category delete whose row is already gone answers 404, not success.
 * - A folder / category / theme another workspace's note points at is not
 *   deleted: the delete ends in placement_changed (409), keeping both.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';
import type { Stage1Db } from '../../../../tests/helpers/notes-stage1-db';
import type { PrismaInstance } from '../../note-record';

let db: Stage1Db;
let view: PrismaInstance | null = null;
const prismaProxy = new Proxy(
  {},
  { get: (_t, key) => ((view ?? db.prisma) as Record<string, unknown>)[key as string] },
);
mock.module('../../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));

const { lineNote, lineNotes, organizeDb } =
  await import('../../../../tests/helpers/notes-organize-fixture');
const { request, json } = await import('../../../../tests/helpers/notes-stage1-seed');
const { hookedDb } = await import('./organize-test-harness');
const { notesRoutes } = await import('../../../../routes/memory/notes.routes');
const { noteFoldersRoutes } = await import('../../../../routes/memory/notes/note-folders.routes');
const { categoriesRoutes } = await import('../../../../routes/organization/categories');
const { deleteThemeWithNotes } = await import('../../placement/theme-delete');

const { AppError } = await import('../../../../middleware/error-handler');

const app = new Elysia()
  .onError(({ error, set }) => {
    // The app's global handler maps AppError (e.g. the category route's 404) the same way.
    if (error instanceof AppError) {
      set.status = error.statusCode;
      return { error: error.message, code: error.code };
    }
  })
  .use(notesRoutes)
  .use(noteFoldersRoutes)
  .use(categoriesRoutes);
type Row = Record<string, unknown>;
const note = (id: string) => db.find('note', { id }) as Row;
const record = (id: string) => db.find('noteAutoOrganization', { noteId: id });
const carry = (id: string) => db.find('noteOrganizeCarryover', { noteId: id });
/** Another writer's committed changes (they survive this request's rollbacks). */
const place = (id: string, cols: Row) =>
  db.concurrently((rows) => Object.assign(rows('note').find((n) => n.id === id) as Row, cols));
const organizerPlaces = (id: string, folderId: number) => {
  place(id, { folderId });
  db.concurrently((rows) =>
    rows('noteAutoOrganization').push({
      noteId: id,
      workspaceId: null,
      folderId,
      folderCreated: true,
      runId: 0,
      organizedAt: new Date(),
    }),
  );
};
const failureRow = (noteId: string, extra: Row = {}) =>
  db.concurrently((rows) =>
    rows('noteOrganizeCarryover').push({
      noteId,
      workspaceId: null,
      folderId: null,
      seedNoteId: null,
      failCount: 1,
      runId: 0,
      ...extra,
    }),
  );
type Next = (a: Row) => Promise<unknown>;
/** A hook that runs `act` once, before the first call `when` picks. */
const once = (when: (args: Row) => boolean, act: (args: Row) => void) => {
  let done = false;
  return async (args: Row, next: Next) => {
    if (!done && when(args)) {
      done = true;
      act(args);
    }
    return next(args);
  };
};
/** The same, but right after that call has read. */
const onceAfter = (when: (args: Row) => boolean, act: (args: Row) => void) => {
  let done = false;
  return async (args: Row, next: Next) => {
    const result = await next(args);
    if (!done && when(args)) {
      done = true;
      act(args);
    }
    return result;
  };
};

beforeEach(() => {
  view = null;
  db = organizeDb({
    folders: [
      { id: 1, name: 'A' },
      { id: 3, name: 'G系統' },
    ],
    notes: [
      ...lineNotes('A', 3, { prefix: 'HA', extra: { folderId: 1 } }),
      ...lineNotes('G', 3, { offset: 10 }),
      lineNote('A101', 'A', 20),
      ...lineNotes('B', 3, { offset: 30 }),
    ],
  });
  for (const id of ['G001', 'G002', 'G003']) organizerPlaces(id, 3);
});

describe('B1 a placement save re-checks the placement it read', () => {
  it('exempts a note the organizer filed between the read and the write', async () => {
    let reads = 0;
    view = hookedDb(db, {
      note: {
        async findFirst(args, next) {
          const row = await next(args);
          // The organizer files A101 right after saveNote's first read of it.
          if ((args.where as Row).id === 'A101' && (reads += 1) === 1) organizerPlaces('A101', 1);
          return row;
        },
      },
    });
    const res = await request(app, '/notes/A101', json('PATCH', { placement: { kind: 'none' } }));
    expect(res.status).toBe(200);
    expect(note('A101')).toMatchObject({ folderId: null, organizeExempt: true });
    expect(record('A101')).toBeUndefined();
  });
});

describe('B2 deletes release exactly the notes they moved', () => {
  it('a folder: a note filed between the read and the move is moved and released', async () => {
    view = hookedDb(db, {
      note: {
        findMany: onceAfter(
          (a) => (a.where as Row).folderId === 3,
          () => {
            organizerPlaces('B001', 3);
            failureRow('B001');
          },
        ),
      },
    });
    const res = await request(app, '/note-folders/3', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(note('B001')).toMatchObject({ folderId: null, organizeExempt: true });
    expect(record('B001')).toBeUndefined();
    expect(carry('B001')).toBeUndefined();
  });

  it('a folder: a note filed after the move is not left to SetNull', async () => {
    view = hookedDb(db, {
      noteFolder: {
        deleteMany: once(
          () => true,
          () => place('B002', { folderId: 3 }),
        ),
      },
    });
    const res = await request(app, '/note-folders/3', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(db.find('noteFolder', { id: 3 })).toBeUndefined();
    expect(note('B002')).toMatchObject({ folderId: null, organizeExempt: true });
  });

  it('a category: notes that arrive before or after the move are moved and exempted', async () => {
    db.rows('category').push({ id: 7, name: 'c', workspaceId: null });
    place('B001', { categoryId: 7 });
    view = hookedDb(db, {
      note: {
        findMany: onceAfter(
          (a) => (a.where as Row).categoryId === 7,
          () => {
            place('B002', { categoryId: 7 });
            failureRow('B002');
          },
        ),
      },
      category: {
        deleteMany: once(
          () => true,
          () => place('B003', { categoryId: 7 }),
        ),
      },
    });
    const res = await request(app, '/categories/7', { method: 'DELETE' });
    expect(res.status).toBe(200);
    for (const id of ['B001', 'B002', 'B003']) {
      expect(note(id)).toMatchObject({ categoryId: null, organizeExempt: true });
    }
    expect(carry('B002')).toBeUndefined();
  });

  it('a theme: a note its move missed is not released; a late one is moved', async () => {
    db.rows('theme').push({ id: 70, name: 't', categoryId: null, workspaceId: null });
    place('B001', { themeId: 70 });
    place('B002', { themeId: 70 });
    view = hookedDb(db, {
      note: {
        updateMany: once(
          (a) => (a.where as Row).id === 'B001',
          () => {
            // A person moved B001 out of the theme first; its history is not this delete's.
            place('B001', { themeId: null, folderId: 1 });
            failureRow('B001');
          },
        ),
      },
      theme: {
        deleteMany: once(
          () => true,
          () => place('B003', { themeId: 70 }),
        ),
      },
    });
    await deleteThemeWithNotes(view, 70, null);
    expect(note('B001')).toMatchObject({ folderId: 1, organizeExempt: false });
    expect(carry('B001')).toBeDefined();
    expect(note('B002')).toMatchObject({ themeId: null, organizeExempt: true });
    expect(note('B003')).toMatchObject({ themeId: null, organizeExempt: true });
  });
});

describe('B3 a person’s folder delete drops every carry-over bound for it', () => {
  it('removes the row even when it keeps a failure history', async () => {
    failureRow('B001', { folderId: 3, seedNoteId: 'G001', failCount: 2 });
    failureRow('B002', { folderId: 3, seedNoteId: 'G001', failCount: 0 });
    const res = await request(app, '/note-folders/3', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(carry('B001')).toBeUndefined();
    expect(carry('B002')).toBeUndefined();
  });
});

describe('B4 a category delete that removed nothing is not a success', () => {
  it('answers 404 and keeps the notes where they were', async () => {
    db.rows('category').push({ id: 7, name: 'c', workspaceId: null });
    place('B001', { categoryId: 7 });
    view = hookedDb(db, {
      category: {
        // Another request deleted the category first.
        deleteMany: once(
          () => true,
          () =>
            db.concurrently((rows) => {
              const list = rows('category');
              list.splice(
                list.findIndex((c) => c.id === 7),
                1,
              );
            }),
        ),
      },
    });
    const res = await request(app, '/categories/7', { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(note('B001').organizeExempt).toBe(false);
  });
});

describe('B5 a delete does not go through while another workspace’s note points at it', () => {
  // NOTE: the FKs are folderId / categoryId / themeId alone, so the delete's
  // emptiness check must not be narrowed to the request's workspace: another
  // partition's note would otherwise reach 未分類 through SetNull, unmarked.
  it('a folder: answers 409 and keeps the folder and that note', async () => {
    db.rows('note').push(lineNote('W1', 'B', 50, { workspaceId: 2, folderId: 3 }));
    const res = await request(app, '/note-folders/3', { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(db.find('noteFolder', { id: 3 })).toBeDefined();
    expect(note('W1')).toMatchObject({ folderId: 3, workspaceId: 2 });
  });

  it('a category: answers 409 and keeps the category and that note', async () => {
    db.rows('category').push({ id: 7, name: 'c', workspaceId: null });
    db.rows('note').push(lineNote('W1', 'B', 50, { workspaceId: 2, categoryId: 7 }));
    const res = await request(app, '/categories/7', { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(db.find('category', { id: 7 })).toBeDefined();
    expect(note('W1')).toMatchObject({ categoryId: 7, workspaceId: 2 });
  });

  it('a theme: throws placement_changed and keeps the theme and that note', async () => {
    db.rows('theme').push({ id: 70, name: 't', categoryId: null, workspaceId: null });
    db.rows('note').push(lineNote('W1', 'B', 50, { workspaceId: 2, themeId: 70 }));
    await expect(deleteThemeWithNotes(db.prisma, 70, null)).rejects.toMatchObject({
      code: 'placement_changed',
    });
    expect(db.find('theme', { id: 70 })).toBeDefined();
    expect(note('W1')).toMatchObject({ themeId: 70, workspaceId: 2 });
  });
});
