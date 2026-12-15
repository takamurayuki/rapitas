/**
 * note-index-invalidation.test
 *
 * The write paths that must drop ラピ's per-workspace note index (nav78 design
 * §2.3 索引): the migration resolve, the initial placement, and — after their
 * transaction commits, so a rebuild that read the pre-commit rows is thrown
 * away — the linked-note creates and the consistency job's follow and
 * normalisations; and a delete from the NULL context drops the deleted note's
 * own workspace too.
 *
 * The index module is replaced by a spy that records, per drop, whether a
 * transaction of the in-memory database was still open.
 * mock.module is process-global — run this file with --isolate.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { createStage1Db, type Stage1Db } from '../../../tests/helpers/notes-stage1-db';
import { seedStage1 } from '../../../tests/helpers/notes-stage1-seed';
import { runInWorkspace } from '../../tenancy/workspace-context';

const drops: Array<{ ws: number | null; inTx: boolean }> = [];
let openTx = 0;
const real = { ...(await import('./note-lexical-index')) };
mock.module('./note-lexical-index', () => ({
  ...real,
  invalidateNoteLexicalIndex: (ws: number | null) => {
    drops.push({ ws, inTx: openTx > 0 });
  },
}));
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: async () => ({ content: 'TITLE: 成果\nBODY:\n## 結論\nできた', tokensUsed: 0 }),
}));

const { resolveMigrationItem } = await import('../note-migration');
const { runPlacementInitialMigration } = await import('../placement/placement-initial');
const { createDeliverableForTask } = await import('../deliverables/deliverable-create');
const { recordTaskCompletionTx } = await import('../deliverables/deliverable-completion');
const { createNotesBatch } = await import('../batch/note-batch');
const { runPlacementConsistencyCheck } = await import('../placement/placement-consistency-job');
const { deleteNote } = await import('../note-service');
const { computeNoteVersion } = await import('../note-version');

let db: Stage1Db;
const p = () => db.prisma as never;

/** Track open transactions on the in-memory database. */
function trackTransactions(target: Stage1Db): Stage1Db {
  const inner = target.prisma.$transaction as (arg: unknown) => Promise<unknown>;
  target.prisma.$transaction = async (arg: unknown) => {
    if (Array.isArray(arg)) return inner(arg);
    openTx += 1;
    try {
      return await inner(arg);
    } finally {
      openTx -= 1;
    }
  };
  return target;
}

const committedDropOf = (ws: number | null) => drops.some((d) => d.ws === ws && !d.inTx);

beforeEach(() => {
  drops.length = 0;
  openTx = 0;
});

describe('paths without a transaction', () => {
  it('POST /notes/migration/resolve: an applied overwrite drops the index', async () => {
    const fields = { title: '旧', content: '旧本文', tags: '[]', docType: null };
    db = trackTransactions(
      createStage1Db({ note: [{ id: 'm1', ...fields, version: computeNoteVersion(fields) }] }),
    );
    const out = await resolveMigrationItem(p(), {
      id: 'm1',
      ifVersion: computeNoteVersion(fields),
      title: '新',
      content: '新しい本文',
      tags: [],
      docType: null,
    });
    expect(out.status).toBe('applied');
    expect(committedDropOf(null)).toBe(true);
  });

  it('the initial placement drops the placed note’s workspace', async () => {
    db = trackTransactions(
      createStage1Db({
        theme: [{ id: 9, workspaceId: 2 }],
        task: [{ id: 90, themeId: 9, workspaceId: 2 }],
        note: [{ id: 'ws2', workspaceId: 2 }],
        noteTaskLink: [{ noteId: 'ws2', taskId: 90, workspaceId: 2 }],
      }),
    );
    expect((await runPlacementInitialMigration(p())).placed).toBe(1);
    expect(committedDropOf(2)).toBe(true);
  });

  it('a delete from the NULL context drops the deleted note’s workspace too', async () => {
    db = trackTransactions(seedStage1());
    expect(await deleteNote(p(), 'other-ws')).toBe(true);
    expect(drops.map((d) => d.ws).sort()).toEqual([2, null].sort());
  });
});

describe('after the transaction commits', () => {
  it('a deliverable note created from a completion', async () => {
    db = trackTransactions(
      createStage1Db({
        theme: [{ id: 10, name: '英語' }],
        task: [{ id: 7, title: '単元1', themeId: 10, status: 'done' }],
        workflowFile: [
          { taskId: 7, fileType: 'verify', content: `# 検証\n\n${'確認した。'.repeat(60)}` },
        ],
      }),
    );
    await recordTaskCompletionTx(p(), 7, 'manual', new Date());
    expect(await createDeliverableForTask(p(), 7)).toBe('created');
    expect(committedDropOf(null)).toBe(true);
  });

  it('a note created by POST /notes/batch', async () => {
    db = trackTransactions(seedStage1());
    const [result] = await createNotesBatch(p(), [
      { id: 'roadmap-x', title: '締め', content: '', source: 'roadmap', taskIds: [102] },
    ]);
    expect(result.status).toBe('created');
    expect(committedDropOf(null)).toBe(true);
  });

  it('the consistency job’s follow move', async () => {
    db = trackTransactions(seedStage1());
    (db.find('task', { id: 101 }) as Record<string, unknown>).themeId = 11;
    expect(await runPlacementConsistencyCheck(p())).toMatchObject({ moved: 1 });
    expect(committedDropOf(null)).toBe(true);
  });

  // A normalisation writes the note too, so @updatedAt moves and the index's
  // tie-break order (updatedAt) would go stale if it were kept.
  it('the consistency job’s normalisation of a note whose source task is gone', async () => {
    db = trackTransactions(seedStage1());
    (db.find('note', { id: 'deliverable-task-101' }) as Record<string, unknown>).sourceTaskId =
      null;
    expect(await runPlacementConsistencyCheck(p())).toMatchObject({ moved: 0, normalized: 1 });
    expect(committedDropOf(null)).toBe(true);
  });

  it('the consistency job’s normalisation of a dangling source task id', async () => {
    db = trackTransactions(seedStage1());
    (db.find('note', { id: 'deliverable-task-101' }) as Record<string, unknown>).sourceTaskId =
      4242;
    expect(await runPlacementConsistencyCheck(p())).toMatchObject({ moved: 0, normalized: 1 });
    expect(committedDropOf(null)).toBe(true);
  });

  it('the consistency job’s clearing of a stopped note’s dangling source, in its workspace', async () => {
    db = trackTransactions(seedStage1());
    db.rows('note').push({
      ...(db.find('note', { id: 'other-ws' }) as Record<string, unknown>),
      id: 'ws2-moved',
      source: 'deliverable',
      sourceTaskId: 4243,
      followsTask: false,
    });
    expect(await runPlacementConsistencyCheck(p())).toMatchObject({ moved: 0, normalized: 1 });
    expect(committedDropOf(2)).toBe(true);
  });

  it('runs inside workspace 2 for a workspace-2 note', async () => {
    db = trackTransactions(seedStage1());
    await runInWorkspace(2, async () => {
      const [result] = await createNotesBatch(p(), [
        { id: 'roadmap-ws2', title: '締め', content: '', source: 'roadmap', taskIds: [200] },
      ]);
      expect(result.status).toBe('created');
    });
    expect(committedDropOf(2)).toBe(true);
  });
});
