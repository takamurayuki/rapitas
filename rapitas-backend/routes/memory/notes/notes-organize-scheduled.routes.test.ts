/**
 * notes-organize-scheduled.routes.test
 *
 * The scheduled run as the notes screen sees it (nav78 §4.3 conditions 3
 * and 4): after a scheduled tick, `GET /notes/organize/runs` answers that
 * run as the latest one (trigger `scheduled`, its counts), also when a
 * manual run came before it; and `POST /notes/organize` answers 409
 * `organize_running` while a scheduled run of the same workspace is in
 * progress, without writing a record of its own.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';
import type { Stage1Db } from '../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));
// Holds only the next namer call open, so one run can be kept in progress
// while a run in another workspace goes through; `arrive` tells the test the
// held run has reached the namer (its guard is taken).
let held: Promise<void> | null = null;
let arrive: (() => void) | null = null;
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: async () => {
    const wait = held;
    held = null;
    arrive?.();
    arrive = null;
    await wait;
    return { content: 'NAME: まとめ' };
  },
}));

const { lineNotes, organizeDb } = await import('../../../tests/helpers/notes-organize-fixture');
const { request } = await import('../../../tests/helpers/notes-stage1-seed');
const { notesOrganizeRoutes } = await import('./notes-organize.routes');
const { notesRoutes } = await import('../notes.routes');
const { runScheduledNoteOrganize } =
  await import('../../../services/notes/organize/organize-scheduled');

const app = new Elysia().use(notesRoutes).use(notesOrganizeRoutes);
type Row = Record<string, unknown>;
const post = (ws?: number) => request(app, '/notes/organize', { method: 'POST' }, ws);
const runs = (ws?: number) => request(app, '/notes/organize/runs', undefined, ws);
const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  held = null;
  arrive = null;
  db = organizeDb({
    notes: [
      ...lineNotes('G', 3),
      ...lineNotes('G', 2, { prefix: 'W', offset: 10, extra: { workspaceId: 2 } }),
    ],
    extra: {
      userSettings: [
        { id: 1, workspaceId: null, noteOrganizeScheduledEnabled: true },
        { id: 2, workspaceId: 2, noteOrganizeScheduledEnabled: true },
      ],
    },
  });
});

describe('§4.3-4 the scheduled result on the notes screen', () => {
  it('answers the scheduled run as the latest run', async () => {
    const outcomes = await runScheduledNoteOrganize(db.prisma as never);
    expect(outcomes.get(null)).toBe('ran');
    const scheduled = db.rows('noteOrganizeRun').find((r) => r.workspaceId === null) as Row;
    const { status, body } = await runs();
    expect(status).toBe(200);
    expect(body.run).toMatchObject({
      id: scheduled.id,
      trigger: 'scheduled',
      status: 'succeeded',
      movedCount: 3,
      createdFolders: 1,
      deferredCount: 0,
    });
    // Each workspace sees its own scheduled run.
    const other = await runs(2);
    expect(other.body.run).toMatchObject({ trigger: 'scheduled', movedCount: 2 });
    expect((other.body.run as Row).id).not.toBe(scheduled.id);
  });

  it('answers a scheduled run that came after a manual one', async () => {
    const manual = await post();
    expect(manual.status).toBe(200);
    await runScheduledNoteOrganize(db.prisma as never, {
      now: () => new Date(Date.now() + HOUR),
    });
    const { body } = await runs();
    expect(body.run).toMatchObject({ trigger: 'scheduled', status: 'succeeded', movedCount: 0 });
    expect((body.run as Row).id).not.toBe(manual.body.runId);
  });
});

describe('§4.3-3 a manual request during a scheduled run', () => {
  it('answers 409 organize_running and writes no record; another workspace is not blocked', async () => {
    let open: () => void = () => {};
    held = new Promise<void>((r) => (open = r));
    const reached = new Promise<void>((r) => (arrive = r));
    const scheduled = runScheduledNoteOrganize(db.prisma as never);
    try {
      // Sent only once the scheduled run holds the guard and waits in its namer.
      await reached;
      const refused = await post();
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ success: false, error: 'organize_running' });
      expect(db.rows('noteOrganizeRun').map((r) => r.trigger)).toEqual(['scheduled']);
      // While the NULL partition's scheduled run waits, workspace 2 has not started yet.
      const elsewhere = await post(2);
      expect(elsewhere.status).toBe(200);
    } finally {
      open();
    }
    const outcomes = await scheduled;
    expect(outcomes.get(null)).toBe('ran');
  });
});
