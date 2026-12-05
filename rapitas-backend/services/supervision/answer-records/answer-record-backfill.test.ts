/**
 * answer-record-backfill.test
 *
 * The backfill on a real SQLite database: running it again never adds rows,
 * later outcomes are picked up, dry-run writes nothing, and one failing task
 * neither blocks the others nor leaves a partial save.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  at,
  closeDb,
  db,
  NOW,
  pause,
  PROXY,
  resetDb,
  rowCount,
  task,
  tr,
} from './answer-record.fixture';

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../../config/database', () => ({ prisma: db }));

const { collectAnswerRecords } = await import('./answer-record-collect');
const { upsertAnswerRecords } = await import('./answer-record-store');
const { runBackfill } = await import('../../../scripts/backfill-answer-records');
const { computeOutcome } = await import('./answer-record-outcome');
const { primaryOf } = await import('./answer-record-group');
type Db = Parameters<typeof runBackfill>[0];
const asDb = db as unknown as Db;
const collect = () => collectAnswerRecords(asDb, NOW);

beforeEach(resetDb);
afterAll(closeDb);

describe('the backfill', () => {
  async function seed() {
    for (const s of [10, 1000]) {
      const id = await task();
      await pause(id, s);
      await tr(id, s + 10, 'question_resolved', { meta: { sourceLabel: PROXY } });
    }
  }

  test('run twice: rows do not grow, the second run only updates', async () => {
    await seed();
    expect(await runBackfill(asDb, { dryRun: false, now: NOW })).toMatchObject({
      collected: 2,
      created: 2,
      updated: 0,
      failed: 0,
    });
    expect(await runBackfill(asDb, { dryRun: false, now: NOW })).toMatchObject({
      created: 0,
      updated: 2,
      failed: 0,
    });
    expect(await rowCount()).toBe(2);
    const row = await db.assistantAction.findFirstOrThrow({ orderBy: { id: 'asc' } });
    expect(row.createdAt.getTime()).toBe(at(20).getTime());
  });

  test('a later bounce is picked up by the next run without adding a row', async () => {
    await seed();
    await runBackfill(asDb, { dryRun: false, now: NOW });
    const [first] = await db.task.findMany({ orderBy: { id: 'asc' } });
    await tr(first.id, 30, 'verify_repair', { actor: 'system' });
    await runBackfill(asDb, { dryRun: false, now: NOW });
    expect(await rowCount()).toBe(2);
    const row = await db.assistantAction.findFirstOrThrow({ where: { taskId: first.id } });
    expect(JSON.parse(row.resultJson!).outcome.bounceCount).toBe(1);
  });

  test('--dry-run writes nothing', async () => {
    await seed();
    expect(await runBackfill(asDb, { dryRun: true, now: NOW })).toMatchObject({
      collected: 2,
      created: 0,
    });
    expect(await rowCount()).toBe(0);
  });

  test('a second save started between the first one read and write does not duplicate', async () => {
    await seed();
    const records = await collect();
    let second: Promise<unknown> | null = null;
    await upsertAnswerRecords(asDb, records, {
      afterRead: async () => {
        if (second) return;
        second = upsertAnswerRecords(asDb, records);
        await new Promise((r) => setTimeout(r, 300));
      },
    });
    await second;
    expect(await rowCount()).toBe(2);
  });

  test('the Task row write order is taken before the keys are read, and updatedAt is kept', async () => {
    await seed();
    const records = await collect();
    const [first] = await db.task.findMany({ orderBy: { id: 'asc' } });
    const calls: string[] = [];
    const spyDb = {
      $transaction: <T>(fn: (tx: unknown) => Promise<T>) =>
        db.$transaction((tx) =>
          fn({
            $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => {
              calls.push(`raw:${q.join('?')}:${v.join(',')}`);
              return tx.$executeRaw(q, ...v);
            },
            assistantAction: {
              findMany: (a: never) => (calls.push('read'), tx.assistantAction.findMany(a)),
              create: (a: never) => (calls.push('create'), tx.assistantAction.create(a)),
              update: (a: never) => tx.assistantAction.update(a),
            },
          }),
        ),
    } as unknown as Db;
    await upsertAnswerRecords(spyDb, records);
    expect(calls.slice(0, 3)).toEqual([
      `raw:UPDATE "Task" SET "id" = "id" WHERE "id" = ?:${first.id}`,
      'read',
      'create',
    ]);
    const after = await db.task.findUniqueOrThrow({ where: { id: first.id } });
    expect(after.updatedAt.getTime()).toBe(first.updatedAt.getTime());
  });

  test('one task failing to save: counted as failed, rolled back, the other task saved', async () => {
    await seed();
    const [bad] = await db.task.findMany({ orderBy: { id: 'asc' } });
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_one BEFORE INSERT ON "AssistantAction" WHEN NEW."taskId" = ${bad.id} BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    try {
      expect(await runBackfill(asDb, { dryRun: false, now: NOW })).toMatchObject({
        created: 1,
        failed: 1,
      });
      expect(await db.assistantAction.count({ where: { taskId: bad.id } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_one');
    }
  });
});

// Pure rules the backfill stores; kept here so the collect test stays within 300 lines.
describe('what the backfill stores as the outcome and the answerer', () => {
  test.each([
    [
      'asked again, then a later answer completed the task',
      [
        { id: 11, cause: 'file_saved:question', toStatus: 'awaiting_question' },
        { id: 30, cause: 'file_saved:verify', toStatus: 'completed' },
      ],
      20,
      'completed',
      false,
    ],
    [
      'completed in the window, reopened since',
      [{ id: 11, cause: 'file_saved:verify', toStatus: 'completed' }],
      Number.POSITIVE_INFINITY,
      'in_progress',
      true,
    ],
    ['never completed, task completed now', [], Number.POSITIVE_INFINITY, 'completed', false],
    [
      'completed exactly at the window end is the next answer',
      [{ id: 20, cause: 'file_saved:verify', toStatus: 'completed' }],
      20,
      'completed',
      false,
    ],
  ] as const)(
    'completion is read from the window, not the task now: %s',
    (_name, transitions, windowEndId, taskStatus, completed) => {
      const r = computeOutcome({
        lastAnswerId: 10,
        windowEndId,
        transitions: [...transitions],
        taskStatus,
        now: NOW,
      });
      expect(r.outcome.completed).toBe(completed);
    },
  );

  test('the same history gives the same completion whatever the task status is now', () => {
    const transitions = [{ id: 11, cause: 'file_saved:verify', toStatus: 'completed' }];
    const at = (taskStatus: string) =>
      computeOutcome({
        lastAnswerId: 10,
        windowEndId: Number.POSITIVE_INFINITY,
        transitions,
        taskStatus,
        now: NOW,
      }).outcome;
    expect(at('in_progress')).toEqual(at('completed'));
  });

  test.each([
    ['source missing', 'user', {}, 'unknown'],
    ['source empty', 'user', { source: '' }, 'unknown'],
    ['source not recognised', 'user', { source: 'ui' }, 'unknown'],
    ['source a person', 'user', { source: 'ユーザー' }, 'human'],
    ['source the proxy', 'user', { source: 'オペレーター' }, 'proxy'],
    ['adopted automatically', 'user', { source: 'システム（自動採用）' }, null],
    ['actor system, source missing', 'system', {}, null],
    ['actor system, source a person', 'system', { source: 'ユーザー' }, null],
  ] as const)('a revision routed from an answer, %s', (_name, actor, extra, by) => {
    const row = {
      id: 20,
      taskId: 1,
      cause: 'plan_revision_requested',
      actor,
      fromStatus: 'awaiting_question',
      toStatus: 'research_done',
      createdAt: NOW,
      metadata: JSON.stringify({ instruction: 'x', routing: 'revision', ...extra }),
    };
    const picked = primaryOf({ key: 'pause:10', pause: null, rows: [row] });
    expect(picked?.by ?? null).toBe(by);
  });
});
