/**
 * organize-scheduled-targets.test
 *
 * nav78 §4.3 completion condition 5 through the scheduled path: the
 * scheduled step runs stage 2's run itself, so the §4.2 conditions it shares
 * with the manual run hold there too. Shown on the fixed data of §4.2-1
 * (only §3.1 targets move; every other kind keeps its three placement
 * columns, other workspaces included), §4.2-9 (a move leaves `updatedAt` and
 * `version` as they were), §4.2-2 (a note a person moved away is not taken
 * back) and §4.2-5(c) (a rerun with nothing new moves and creates nothing).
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
mock.module('../../../../utils/ai-client', () => ({
  sendAIMessage: async () => {
    throw new Error('no model in tests');
  },
}));

const { lineNote, lineNotes, organizeDb, fixedNamer } =
  await import('../../../../tests/helpers/notes-organize-fixture');
const { placements, lastRun } = await import('./organize-test-harness');
const { runScheduledNoteOrganize } = await import('../organize-scheduled');
const { request, json } = await import('../../../../tests/helpers/notes-stage1-seed');
const { notesRoutes } = await import('../../../../routes/memory/notes.routes');

type Row = Record<string, unknown>;
const HOUR = 60 * 60 * 1000;
let nowMs = Date.parse('2026-12-01T00:00:00Z');
const tick = (hours = 0) => {
  nowMs += hours * HOUR;
  return runScheduledNoteOrganize(db.prisma as never, {
    now: () => new Date(nowMs),
    nameFolder: fixedNamer(),
  });
};

/** The §4.2-1 kinds (as in organize-targets.test), every one with A-line text. */
function seed(): Stage1Db {
  let k = 10;
  const a = (id: string, extra: Row = {}) => lineNote(id, 'A', k++, extra);
  return organizeDb({
    folders: [
      { id: 1, name: 'A' },
      { id: 2, name: 'B' },
      { id: 3, name: 'C' },
      { id: 9, name: '他WS', workspaceId: 2 },
    ],
    notes: [
      ...lineNotes('A', 3, { prefix: 'HA', extra: { folderId: 1 } }),
      ...lineNotes('B', 3, { prefix: 'HB', offset: 3, extra: { folderId: 2 } }),
      ...lineNotes('G', 3, { prefix: 'HG', offset: 6, extra: { folderId: 3 } }),
      a('move-unclassified'),
      a('move-organized-misfit', { folderId: 2 }),
      a('keep-linked'),
      a('keep-source-task', { sourceTaskId: 100 }),
      a('keep-follows', { followsTask: true }),
      a('keep-deliverable', { source: 'deliverable' }),
      a('keep-research', { source: 'research' }),
      a('keep-future-kind', { source: 'future-kind' }),
      a('keep-theme', { themeId: 10 }),
      a('keep-category', { categoryId: 1 }),
      a('keep-human-folder', { folderId: 3 }),
      a('keep-exempt', { organizeExempt: true }),
      a('keep-other-ws', { workspaceId: 2 }),
      a('keep-stale-record', { folderId: 3 }),
    ],
    extra: {
      category: [{ id: 1, name: 'c' }],
      theme: [{ id: 10, name: 't' }],
      task: [{ id: 100, title: 'task' }],
      noteTaskLink: [{ noteId: 'keep-linked', taskId: 100 }],
      noteAutoOrganization: [
        { noteId: 'move-organized-misfit', folderId: 2, runId: 0 },
        { noteId: 'keep-stale-record', folderId: 1, runId: 0 },
      ],
      // Both partitions turned it on: the other workspace runs too, on its own notes only.
      userSettings: [
        { id: 1, workspaceId: null, noteOrganizeScheduledEnabled: true },
        { id: 2, workspaceId: 2, noteOrganizeScheduledEnabled: true },
      ],
    },
  });
}

beforeEach(() => {
  nowMs = Date.parse('2026-12-01T00:00:00Z');
  db = seed();
});

describe('§4.3-5 the stage-2 conditions hold on the scheduled path', () => {
  it('moves only §3.1 targets (4.2-1) and leaves their updatedAt / version as they were (4.2-9)', async () => {
    const before = placements(db);
    const stamps = Object.fromEntries(
      db.rows('note').map((n) => [n.id as string, [(n.updatedAt as Date).getTime(), n.version]]),
    );
    const outcomes = await tick();
    expect(outcomes.get(null)).toBe('ran');
    const run = db.rows('noteOrganizeRun').find((r) => r.workspaceId === null)!;
    expect(run).toMatchObject({
      trigger: 'scheduled',
      status: 'succeeded',
      movedCount: 2,
      skippedCount: 0,
      failedCount: 0,
    });
    const after = placements(db);
    expect(after['move-unclassified']).toEqual([null, null, 1]);
    expect(after['move-organized-misfit']).toEqual([null, null, 1]);
    for (const id of Object.keys(before).filter((i) => !i.startsWith('move-'))) {
      expect([id, after[id]]).toEqual([id, before[id]]);
    }
    for (const n of db.rows('note')) {
      const id = n.id as string;
      expect([id, (n.updatedAt as Date).getTime(), n.version]).toEqual([id, ...stamps[id]]);
    }
    // Workspace 2 ran in its own context: its one A note has no folder to join and stays.
    expect(db.rows('noteOrganizeRun').find((r) => r.workspaceId === 2)).toMatchObject({
      trigger: 'scheduled',
      movedCount: 0,
    });
  });

  it('does not take back a note a person moved (4.2-2), and a rerun changes nothing (4.2-5c)', async () => {
    await tick();
    const { status } = await request(
      new Elysia().use(notesRoutes),
      '/notes/move-unclassified',
      json('PATCH', { placement: { kind: 'none' } }),
    );
    expect(status).toBe(200);
    expect(db.find('note', { id: 'move-unclassified' })).toMatchObject({
      folderId: null,
      organizeExempt: true,
    });
    const before = placements(db);
    const folders = db.rows('noteFolder').length;
    // The first hourly tick past the 24 hours (exactly 24 still holds, §4.3-1).
    await tick(25);
    expect(lastRun(db)).toMatchObject({ trigger: 'scheduled' });
    const runs = db.rows('noteOrganizeRun').filter((r) => r.workspaceId === null);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ status: 'succeeded', movedCount: 0, createdFolders: 0 });
    expect(placements(db)).toEqual(before);
    expect(db.rows('noteFolder')).toHaveLength(folders);
  });
});
