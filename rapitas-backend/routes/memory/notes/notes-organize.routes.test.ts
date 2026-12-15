/**
 * notes-organize.routes.test
 *
 * `POST /notes/organize` and `GET /notes/organize/runs` end to end over the
 * in-memory database (nav78 §3.4, §3.5, §4.2 condition 10): the result shape
 * the notes screen shows, the latest run (a stale `running` row reads as
 * failed), 409 `organize_running` for a second run of the same workspace while
 * one is in progress (another workspace is not blocked), and a run whose plan
 * cannot be made answering 500 with a `failed` record. The result carries the
 * record's errorSummary, which tells a stop after consecutive write failures
 * from one after an unexpected error.
 *
 * The folder namer's model call is replaced; it can be held open to keep a
 * run in progress.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock, beforeEach, spyOn } from 'bun:test';
import { Elysia } from 'elysia';
import type { Stage1Db } from '../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));
let gate: Promise<void> = Promise.resolve();
let calls = 0;
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: async () => {
    calls += 1;
    await gate;
    return { content: 'NAME: まとめ' };
  },
}));

const { lineNotes, organizeDb } = await import('../../../tests/helpers/notes-organize-fixture');
const { request } = await import('../../../tests/helpers/notes-stage1-seed');
const { notesOrganizeRoutes } = await import('./notes-organize.routes');
const { notesRoutes } = await import('../notes.routes');
const { OrganizeExecutor } = await import('../../../services/notes/organize/organize-executor');

// The organize routes registered next to the note CRUD, as the barrel does.
const app = new Elysia().use(notesRoutes).use(notesOrganizeRoutes);
type Row = Record<string, unknown>;
const post = (ws?: number) => request(app, '/notes/organize', { method: 'POST' }, ws);
const runs = (ws?: number) => request(app, '/notes/organize/runs', undefined, ws);

beforeEach(() => {
  gate = Promise.resolve();
  calls = 0;
  db = organizeDb({
    folders: [{ id: 1, name: '雑記' }],
    notes: [
      ...lineNotes('A', 2, { prefix: 'HA', extra: { folderId: 1 } }),
      ...lineNotes('A', 2, { offset: 5 }),
      ...lineNotes('G', 3, { offset: 10 }),
      ...lineNotes('G', 2, { prefix: 'W', offset: 20, extra: { workspaceId: 2 } }),
    ],
  });
});

describe('POST /notes/organize', () => {
  it('answers the moves, created folders and counts', async () => {
    const { status, body } = await post();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: 'succeeded',
      skippedCount: 0,
      failedCount: 0,
      deferredCount: 0,
      deferredReasons: {},
      errorSummary: null,
    });
    expect(typeof body.runId).toBe('number');
    const moved = body.moved as Row[];
    expect(moved.map((m) => [m.noteId, m.folderName])).toEqual([
      ['A001', '雑記'],
      ['A002', '雑記'],
      ['G001', 'まとめ'],
      ['G002', 'まとめ'],
      ['G003', 'まとめ'],
    ]);
    expect(body.createdFolders).toEqual([{ id: 2, name: 'まとめ' }]);
  });

  it('answers 409 organize_running for the same workspace while a run is in progress', async () => {
    let open!: () => void;
    gate = new Promise((resolve) => (open = resolve));
    const first = post();
    while (calls === 0) await new Promise((r) => setTimeout(r, 1));
    const second = await post();
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ success: false, error: 'organize_running' });
    // Another workspace is not blocked by this one.
    gate = Promise.resolve();
    const other = await post(2);
    expect(other.status).toBe(200);
    open();
    expect((await first).status).toBe(200);
    // The refused request left no run record of its own.
    expect(db.rows('noteOrganizeRun').filter((r) => r.workspaceId === null)).toHaveLength(1);
    expect((await post()).status).toBe(200);
  });

  it('answers errorSummary, so a run stopped by an unexpected error is told apart (fix2 C1)', async () => {
    const run = spyOn(OrganizeExecutor.prototype, 'run').mockImplementation(async () => {
      throw new Error('unexpected');
    });
    try {
      const { status, body } = await post();
      expect(status).toBe(200);
      expect(body.status).toBe('failed');
      expect(body.errorSummary).toContain('run_failed:Error');
      // Not the consecutive-write-failure stop the screens word differently.
      expect(body.errorSummary).not.toContain('aborted_after_consecutive_failures');
      const latest = (await runs()).body.run as Row;
      expect(latest).toMatchObject({ status: 'failed', errorSummary: body.errorSummary });
    } finally {
      run.mockRestore();
    }
  });

  it('answers 500 organize_failed and records a failed run when the plan cannot be made', async () => {
    const records = db.prisma.noteAutoOrganization as Record<string, unknown>;
    const original = records.findMany;
    records.findMany = async () => {
      throw new Error('db down');
    };
    try {
      const { status, body } = await post();
      expect(status).toBe(500);
      expect(body).toMatchObject({ success: false, error: 'organize_failed' });
      const run = db.find('noteOrganizeRun', { id: body.runId }) as Row;
      expect(run).toMatchObject({ status: 'failed', movedCount: 0, deferredCount: 0 });
      expect(run.errorSummary).toContain('plan_failed');
      expect(run.finishedAt).not.toBeNull();
    } finally {
      records.findMany = original;
    }
    // The guard was released.
    expect((await post()).status).toBe(200);
  });
});

describe('GET /notes/organize/runs', () => {
  it('is null before any run, then the latest run of the workspace', async () => {
    expect((await runs()).body).toEqual({ success: true, run: null });
    await post();
    await post();
    const { body } = await runs();
    expect(body.run).toMatchObject({
      id: 2,
      trigger: 'manual',
      status: 'succeeded',
      movedCount: 0,
      deferredReasons: {},
    });
    expect((await runs(2)).body.run).toBeNull();
  });

  it('reads a running row older than an hour as failed', async () => {
    db.rows('noteOrganizeRun').push({
      id: 50,
      workspaceId: null,
      trigger: 'manual',
      status: 'running',
      movedCount: 0,
      createdFolders: 0,
      skippedCount: 0,
      failedCount: 0,
      deferredCount: 0,
      deferredReasons: '{}',
      errorSummary: null,
      startedAt: new Date(Date.now() - 2 * 3_600_000),
      finishedAt: null,
    });
    const { body } = await runs();
    expect(body.run).toMatchObject({ id: 50, status: 'failed' });
  });
});
