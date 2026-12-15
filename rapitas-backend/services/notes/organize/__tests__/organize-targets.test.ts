/**
 * organize-targets.test
 *
 * nav78 §4.2 completion condition 1: a manual run moves only §3.1 targets —
 * an unclassified eligible note, and a note the organizer placed whose folder
 * no longer fits. Every other kind keeps its three placement columns, even
 * when its text fits the destination at 1.0. Also: the run stays inside the
 * request's workspace (NULL partition only NULL notes).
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

const { lineNote, lineNotes, organizeDb } =
  await import('../../../../tests/helpers/notes-organize-fixture');
const { SimilarityCache, buildSimilarityModel, folderFit, noteFeatures } =
  await import('../classify');
const { runInWorkspace } = await import('../../../tenancy/workspace-context');
const { organize, placements } = await import('./organize-test-harness');
const { loadOrganizeSnapshot, writeMove } = await import('../store');

/** Every kind §4.2-1 lists, all with A-line text so folder A fits them at 1.0. */
function seed(): Stage1Db {
  let k = 10;
  const a = (id: string, extra: Record<string, unknown> = {}) => lineNote(id, 'A', k++, extra);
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
      // Folder C: a person's G notes, plus the two A notes a person put there.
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
        // The record names another folder: a person moved it since.
        { noteId: 'keep-stale-record', folderId: 1, runId: 0 },
      ],
    },
  });
}

beforeEach(() => {
  db = seed();
});

describe('1 only §3.1 targets move', () => {
  it('confirms the premise: every kept note fits folder A at 1.0', () => {
    const feats = db
      .rows('note')
      .map((n) => noteFeatures(n as { id: string; title: string; content: string }));
    const cache = new SimilarityCache(buildSimilarityModel(feats));
    const f = (id: string) => feats.find((x) => x.id === id)!;
    const folderA = ['HA001', 'HA002', 'HA003'].map(f);
    for (const n of db.rows('note').filter((r) => String(r.id).startsWith('keep-'))) {
      expect(folderFit(f(n.id as string), folderA, cache)).toBe(1);
    }
    expect(folderFit(f('move-organized-misfit'), ['HB001', 'HB002', 'HB003'].map(f), cache)).toBe(
      0,
    );
  });

  it('moves the two targets to folder A and leaves every other note as it was', async () => {
    const before = placements(db);
    const result = await organize(db);
    const after = placements(db);
    expect(result.moved.map((m) => m.noteId).sort()).toEqual([
      'move-organized-misfit',
      'move-unclassified',
    ]);
    // Nothing else was even planned: a non-target caught only at write time would be a skip.
    expect(result).toMatchObject({ status: 'succeeded', skippedCount: 0, failedCount: 0 });
    expect(after['move-unclassified']).toEqual([null, null, 1]);
    expect(after['move-organized-misfit']).toEqual([null, null, 1]);
    for (const id of Object.keys(before).filter((i) => !i.startsWith('move-'))) {
      expect([id, after[id]]).toEqual([id, before[id]]);
    }
  });

  it('runs inside workspace 2 without touching the NULL partition', async () => {
    const before = placements(db);
    const result = await runInWorkspace(2, () => organize(db));
    expect(result.moved).toEqual([]);
    expect(placements(db)).toEqual(before);
    expect(db.rows('noteOrganizeRun')[0]).toMatchObject({ workspaceId: 2 });
  });
});

describe('the write re-checks the target rule (§3.5 1件の書き込み)', () => {
  it.each([
    [
      'linked since the read',
      (n: Record<string, unknown>) =>
        db.rows('noteTaskLink').push({ id: 99, noteId: n.id, taskId: 100, workspaceId: null }),
    ],
    ['turned into a deliverable', (n: Record<string, unknown>) => (n.source = 'deliverable')],
    ['given a source task', (n: Record<string, unknown>) => (n.sourceTaskId = 100)],
    ['set to follow', (n: Record<string, unknown>) => (n.followsTask = true)],
    ['exempted', (n: Record<string, unknown>) => (n.organizeExempt = true)],
    ['placed on a theme', (n: Record<string, unknown>) => (n.themeId = 10)],
  ])('skips a note %s, writing nothing', async (_label, change) => {
    const snapshot = await loadOrganizeSnapshot(db.prisma as never, null);
    const read = snapshot.notes.find((n) => n.id === 'move-unclassified')!;
    const row = db.find('note', { id: 'move-unclassified' }) as Record<string, unknown>;
    change(row);
    const outcome = await writeMove(db.prisma as never, null, {
      note: read,
      toFolderId: 1,
      folderCreated: false,
      runId: 1,
      now: new Date(),
    });
    expect(outcome).toBe('skipped');
    expect(row.folderId).toBeNull();
    expect(
      db.rows('noteAutoOrganization').find((r) => r.noteId === 'move-unclassified'),
    ).toBeUndefined();
  });
});
