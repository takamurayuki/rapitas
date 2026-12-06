/**
 * settings-note-organize-scope.test (nav78 design §1.5, §3.4)
 *
 * GET / PATCH /settings over the in-memory database for
 * `noteOrganizeScheduledEnabled`:
 *
 * - The value is read from, and written to, the row of the request's
 *   workspace (NULL partition included) by an explicit condition — never
 *   another workspace's row the unscoped `findFirst()` happens to return —
 *   and it reads the same as the scheduled job's reader.
 * - A PATCH that carries it saves it in the same transaction as the body
 *   update: when that write fails, the body fields are not left saved.
 *   PATCHes without it do not open a transaction.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';
import type { Stage1Db } from '../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
let client: Record<string, unknown> | null = null;
const prismaProxy = new Proxy(
  {},
  { get: (_t, key) => (client ?? (db.prisma as Record<string, unknown>))[key as string] },
);
mock.module('../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../utils/ai-client', () => ({
  getApiKeyForProvider: async () => null,
  sendAIMessage: async () => {
    throw new Error('no model in tests');
  },
}));

const { createStage1Db } = await import('../../../tests/helpers/notes-stage1-db');
const { request, json } = await import('../../../tests/helpers/notes-stage1-seed');
const { hookedDb } =
  await import('../../../services/notes/organize/__tests__/organize-test-harness');
const { isNoteOrganizeScheduledEnabled } =
  await import('../../../services/notes/organize/organize-schedule-setting');
const { runInWorkspace } = await import('../../../services/tenancy/workspace-context');
const { settingsRoutes } = await import('./settings-routes');

type Row = Record<string, unknown>;
const app = new Elysia().use(settingsRoutes);
const get = (ws?: number) => request(app, '/settings', undefined, ws);
const patch = (body: Row, ws?: number) => request(app, '/settings', json('PATCH', body), ws);
const settingsRows = () => db.rows('userSettings');
const rowOf = (ws: number | null) => settingsRows().find((r) => r.workspaceId === ws);
/** What the scheduled job reads for a workspace (null = the NULL partition). */
const jobReads = (ws: number | null) =>
  ws === null
    ? isNoteOrganizeScheduledEnabled(db.prisma as never)
    : runInWorkspace(ws, () => isNoteOrganizeScheduledEnabled(db.prisma as never));

function seed(rows: Row[]) {
  client = null;
  db = createStage1Db({ userSettings: rows });
}

beforeEach(() => seed([]));

describe('GET /settings reads the request workspace’s row', () => {
  it('does not show another workspace’s value to a request without a workspace', async () => {
    seed([{ id: 1, workspaceId: 2, noteOrganizeScheduledEnabled: true }]);
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.noteOrganizeScheduledEnabled).toBe(false);
    expect(await jobReads(null)).toBe(false);
  });

  it('shows the NULL partition’s own value even when another row comes first', async () => {
    seed([
      { id: 1, workspaceId: 2, noteOrganizeScheduledEnabled: false },
      { id: 2, workspaceId: null, noteOrganizeScheduledEnabled: true },
    ]);
    expect((await get()).body.noteOrganizeScheduledEnabled).toBe(true);
    expect((await get(2)).body.noteOrganizeScheduledEnabled).toBe(false);
    expect([await jobReads(null), await jobReads(2)]).toEqual([true, false]);
  });
});

describe('PATCH /settings writes the request workspace’s row', () => {
  it('never writes another workspace’s row; creates the NULL partition’s own row', async () => {
    seed([{ id: 1, workspaceId: 2, noteOrganizeScheduledEnabled: false }]);
    const { status, body } = await patch({ noteOrganizeScheduledEnabled: true });
    expect(status).toBe(200);
    expect(body.noteOrganizeScheduledEnabled).toBe(true);
    expect(rowOf(2)!.noteOrganizeScheduledEnabled).toBe(false);
    expect(rowOf(null)).toMatchObject({ workspaceId: null, noteOrganizeScheduledEnabled: true });
    // The job reads what the screen saved, for that partition only.
    expect([await jobReads(null), await jobReads(2)]).toEqual([true, false]);
    expect((await get()).body.noteOrganizeScheduledEnabled).toBe(true);
  });

  it('updates the existing row of the partition instead of adding one', async () => {
    seed([
      { id: 1, workspaceId: 2, noteOrganizeScheduledEnabled: true },
      { id: 2, workspaceId: null, noteOrganizeScheduledEnabled: false },
    ]);
    await patch({ noteOrganizeScheduledEnabled: true });
    expect(settingsRows()).toHaveLength(2);
    expect(rowOf(null)!.noteOrganizeScheduledEnabled).toBe(true);
    await patch({ noteOrganizeScheduledEnabled: false }, 2);
    expect(rowOf(2)!.noteOrganizeScheduledEnabled).toBe(false);
    expect(rowOf(null)!.noteOrganizeScheduledEnabled).toBe(true);
  });

  it('with no row at all, keeps to the one row the body creates', async () => {
    const { status } = await patch({ autoGenerateTitle: true, noteOrganizeScheduledEnabled: true });
    expect(status).toBe(200);
    expect(settingsRows()).toHaveLength(1);
    expect(settingsRows()[0]).toMatchObject({
      workspaceId: null,
      autoGenerateTitle: true,
      noteOrganizeScheduledEnabled: true,
    });
  });

  it('a PATCH without the field answers the partition’s own value', async () => {
    seed([
      { id: 1, workspaceId: 2, noteOrganizeScheduledEnabled: true },
      { id: 2, workspaceId: null, noteOrganizeScheduledEnabled: false },
    ]);
    const { status, body } = await patch({ autoGenerateTitle: true });
    expect(status).toBe(200);
    expect(body.noteOrganizeScheduledEnabled).toBe(false);
  });
});

describe('PATCH /settings saves the field with the body or not at all', () => {
  it('a failed write of the field leaves the body fields unsaved and answers 500', async () => {
    seed([
      {
        id: 1,
        workspaceId: null,
        autoGenerateTitle: false,
        noteMemoryEnabled: true,
        noteOrganizeScheduledEnabled: false,
      },
    ]);
    client = hookedDb(db, {
      userSettings: {
        update: async (args, next) => {
          if ('noteOrganizeScheduledEnabled' in (args.data as Row)) throw new Error('db down');
          return next(args);
        },
      },
    }) as unknown as Row;
    const { status } = await patch({
      autoGenerateTitle: true,
      noteMemoryEnabled: false,
      noteOrganizeScheduledEnabled: true,
    });
    expect(status).toBe(500);
    expect(rowOf(null)).toMatchObject({
      autoGenerateTitle: false,
      noteMemoryEnabled: true,
      noteOrganizeScheduledEnabled: false,
    });
  });

  it('a failed noteMemoryEnabled write in the same PATCH keeps all three values', async () => {
    seed([
      {
        id: 1,
        workspaceId: null,
        autoGenerateTitle: false,
        noteMemoryEnabled: true,
        noteOrganizeScheduledEnabled: false,
      },
    ]);
    client = hookedDb(db, {
      userSettings: {
        update: async (args, next) => {
          if ('noteMemoryEnabled' in (args.data as Row)) throw new Error('db down');
          return next(args);
        },
      },
    }) as unknown as Row;
    const { status } = await patch({
      autoGenerateTitle: true,
      noteMemoryEnabled: false,
      noteOrganizeScheduledEnabled: true,
    });
    expect(status).toBe(500);
    expect(rowOf(null)).toMatchObject({
      autoGenerateTitle: false,
      noteMemoryEnabled: true,
      noteOrganizeScheduledEnabled: false,
    });
    expect(await jobReads(null)).toBe(false);
  });

  it('a failed creation of the partition’s row leaves the body fields unsaved too', async () => {
    seed([{ id: 1, workspaceId: 2, autoGenerateTitle: false }]);
    client = hookedDb(db, {
      userSettings: {
        create: async () => {
          throw new Error('db down');
        },
      },
    }) as unknown as Row;
    const { status } = await patch({ autoGenerateTitle: true, noteOrganizeScheduledEnabled: true });
    expect(status).toBe(500);
    expect(settingsRows()).toHaveLength(1);
    expect(rowOf(2)!.autoGenerateTitle).toBe(false);
  });

  it('saves the body and the field together when both go through', async () => {
    seed([{ id: 1, workspaceId: null, autoGenerateTitle: false }]);
    const { status, body } = await patch({
      autoGenerateTitle: true,
      noteOrganizeScheduledEnabled: true,
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ autoGenerateTitle: true, noteOrganizeScheduledEnabled: true });
    expect(rowOf(null)).toMatchObject({
      autoGenerateTitle: true,
      noteOrganizeScheduledEnabled: true,
    });
    expect(db.calls).toContain('$transaction');
  });

  it.each([
    ['the body only', { autoGenerateTitle: true }],
    ['noteMemoryEnabled only', { noteMemoryEnabled: false }],
  ])('a PATCH of %s opens no transaction', async (_label, body) => {
    seed([{ id: 1, workspaceId: null }]);
    expect((await patch(body)).status).toBe(200);
    expect(rowOf(null)).toMatchObject(body);
    expect(db.calls).not.toContain('$transaction');
  });
});
