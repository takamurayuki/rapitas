/**
 * publication-stage-card.sqlite.test
 *
 * The card's post-verify stage against real SQLite: attached by the list
 * annotator while a publication runs, and delivered by the incremental fetch
 * although the stage records never touch Task.updatedAt.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1850-card-stage-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
const client = db as unknown as PostgresClient;

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config', () => ({ prisma: db, createLogger: () => noop }));

const { attachAutoRunCardStatus } = await import('./auto-run-card-status');
const { buildTaskSinceConditions } = await import('./task-since-filter');
const { abandonPublications, resetPublicationActivity, trackPublication } =
  await import('../workflow/publish/publication-activity');
const { STAGE_INSTANCE_ID, flushVerifyStageWrites, traceVerifyStage } =
  await import('../workflow/verify-stage/stage-recorder');
const { sweepInterruptedStages } = await import('../workflow/verify-stage/stage-query');

const OLD = new Date('2026-01-01T00:00:00Z');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  resetPublicationActivity();
  await db.timelineEvent.deleteMany();
  await db.task.deleteMany();
});

const oldTask = (status = 'in-progress', parentId?: number) =>
  db.task.create({ data: { title: 't', status, parentId, createdAt: OLD, updatedAt: OLD } });

const stageStarted = (taskId: number, stage: string, instanceId = STAGE_INSTANCE_ID) =>
  db.timelineEvent.create({
    data: {
      eventType: 'verify_stage_started',
      correlationId: `task-${taskId}`,
      payload: JSON.stringify({
        taskId,
        stage,
        stageRunId: `${taskId}-${stage}-${instanceId}`,
        instanceId,
        startedAt: new Date().toISOString(),
        executionId: 1,
      }),
    },
  });

/** Keeps a publication of the task running until the returned function is called. */
function publishing(taskId: number): () => Promise<void> {
  let release = () => {};
  const work = trackPublication(taskId, () => new Promise<void>((resolve) => (release = resolve)));
  return async () => {
    release();
    await work;
  };
}

/** The same relations GET /tasks loads, annotated the same way. */
async function listStages() {
  const rows = await db.task.findMany({
    where: { parentId: null },
    include: { subtasks: true, theme: true },
    orderBy: { id: 'asc' },
  });
  const tasks = await attachAutoRunCardStatus(client, rows as never[]);
  return (
    tasks as unknown as Array<{
      publicationStage?: string | null;
      subtasks: Array<{ publicationStage?: string | null }>;
    }>
  ).map((t) => [t.publicationStage, ...t.subtasks.map((s) => s.publicationStage)]);
}

async function changedIds(since: Date) {
  const { conditions } = await buildTaskSinceConditions(client, since);
  const rows = await db.task.findMany({
    where: { parentId: null, OR: conditions },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

describe('attachAutoRunCardStatus — publicationStage', () => {
  test('テーマ無しのタスクとサブタスクに段階が付く', async () => {
    const parent = await oldTask();
    const child = await oldTask('in-progress', parent.id);
    await stageStarted(child.id, 'base_sync');
    const done = publishing(child.id);

    expect(await listStages()).toEqual([[null, 'sync']]);
    await done();
  });

  test('blocked の再試行でも段階が出る', async () => {
    const task = await oldTask('blocked');
    await stageStarted(task.id, 'pr_creation');
    const done = publishing(task.id);

    expect(await listStages()).toEqual([['publish']]);
    await done();
  });

  test.each(['done', 'cancelled'])('%s には段階を付けない', async (status) => {
    const task = await oldTask(status);
    await stageStarted(task.id, 'push');
    const done = publishing(task.id);

    expect(await listStages()).toEqual([[null]]);
    await done();
  });

  test('公開が無ければ未終了の記録を出さない', async () => {
    const task = await oldTask();
    await stageStarted(task.id, 'base_sync');

    expect(await listStages()).toEqual([[null]]);
  });

  test('記録も公開も無ければ読まずに null', async () => {
    const reads = mock(async () => []);
    const tasks = [{ id: 1, themeId: null, parentId: null, status: 'in-progress' }];
    const [task] = await attachAutoRunCardStatus(
      { timelineEvent: { findMany: reads } } as unknown as PostgresClient,
      tasks,
    );

    expect((task as { publicationStage?: unknown }).publicationStage).toBeNull();
    expect(reads).not.toHaveBeenCalled();
  });

  test('放棄後の再試行は段階を表示する', async () => {
    const task = await oldTask();
    await stageStarted(task.id, 'verification_gate');
    const abandoned = publishing(task.id);
    abandonPublications(task.id);

    expect(await listStages()).toEqual([[null]]);

    const retry = publishing(task.id);
    await stageStarted(task.id, 'base_sync');
    expect(await listStages()).toEqual([['sync']]);
    await abandoned();
    await retry();
  });

  test('前の起動の段は出さない', async () => {
    const task = await oldTask();
    await stageStarted(task.id, 'push', 'earlier-boot');
    const done = publishing(task.id);

    expect(await listStages()).toEqual([[null]]);
    await done();
  });

  test('読み取り失敗では段階を出さず境界を進めない', async () => {
    const task = await oldTask();
    const done = publishing(task.id);
    const failing = {
      timelineEvent: { findMany: () => Promise.reject(new Error('db down')) },
      workflowQueueItem: { findMany: async () => [] },
    } as unknown as PostgresClient;

    const [row] = await attachAutoRunCardStatus(failing, [
      { id: task.id, themeId: null, parentId: null, status: 'in-progress' },
    ]);
    expect((row as { publicationStage?: unknown }).publicationStage).toBeNull();
    expect((await buildTaskSinceConditions(failing, OLD)).complete).toBe(false);
    await done();
  });
});

// The list and the task's own page must say the same word once the PR exists (task 1965,
// 2026-12-17: the page said CI待ち, the card fell back to PR 準備中 after the publication ended).
describe('attachAutoRunCardStatus — postVerify after the publication ended', () => {
  const settled = (taskId: number, outcome: string) =>
    db.timelineEvent.create({
      data: {
        eventType: 'verify_stages_settled',
        correlationId: `task-${taskId}`,
        payload: JSON.stringify({ taskId, executionId: 1, outcome }),
      },
    });
  const listPostVerify = async () => {
    const rows = await db.task.findMany({ where: { parentId: null }, include: { subtasks: true } });
    const tasks = await attachAutoRunCardStatus(client, rows as never[]);
    return (tasks as unknown as Array<{ postVerify?: { state: string } | null }>).map(
      (t) => t.postVerify?.state ?? null,
    );
  };
  const verifyDone = () =>
    db.task.create({
      data: { title: 't', status: 'in-progress', workflowStatus: 'verify_done', createdAt: OLD },
    });

  test('a passed publication of a verify_done task reads as the CI wait', async () => {
    const task = await verifyDone();
    await settled(task.id, 'passed');
    expect(await listPostVerify()).toEqual(['ci_waiting']);
  });

  test('a publication that did not pass claims nothing', async () => {
    const task = await verifyDone();
    await settled(task.id, 'failed');
    expect(await listPostVerify()).toEqual([null]);
  });

  test('a task before verify_done is not read', async () => {
    const task = await oldTask();
    await settled(task.id, 'passed');
    expect(await listPostVerify()).toEqual([null]);
  });

  /** Writes transitions of the task, oldest first. */
  const transitions = async (taskId: number, ...causes: string[]) => {
    for (const [i, cause] of causes.entries()) {
      await db.workflowTransition.create({
        data: {
          taskId,
          fromStatus: 'verify_done',
          toStatus: 'verify_done',
          actor: 'system',
          cause,
          metadata: JSON.stringify({ reason: 'review_hold' }),
          createdAt: new Date(OLD.getTime() + i * 1000),
        },
      });
    }
  };

  test('row2 a passed publication whose merge is exhausted is not the CI wait', async () => {
    const task = await verifyDone();
    await settled(task.id, 'passed');
    await transitions(task.id, 'verify_awaiting_required_merge', 'auto_merge_exhausted');
    expect(await listPostVerify()).toEqual(['auto_merge_stopped']);
  });

  test('a CI wait without a settle record still reads ci_waiting', async () => {
    const task = await verifyDone();
    await transitions(task.id, 'verify_passed_awaiting_ci');
    expect(await listPostVerify()).toEqual(['ci_waiting']);
  });

  test('a later unrelated hold keeps the stopped state', async () => {
    const task = await verifyDone();
    await settled(task.id, 'passed');
    await transitions(task.id, 'auto_merge_blocked', 'auto_merge_held');
    expect(await listPostVerify()).toEqual(['auto_merge_stopped']);
  });

  test('row1 required-merge hold after a stop reads ci_waiting', async () => {
    const task = await verifyDone();
    await settled(task.id, 'passed');
    await transitions(task.id, 'auto_merge_exhausted', 'verify_awaiting_required_merge');
    expect(await listPostVerify()).toEqual(['ci_waiting']);
  });
});

describe('buildTaskSinceConditions — stage records', () => {
  test('段の記録だけの変化で行が返る', async () => {
    const task = await oldTask();
    await oldTask();
    const before = new Date(Date.now() - 1);

    await traceVerifyStage(task.id, 'base_sync', async () => null);
    await flushVerifyStageWrites();

    expect(await changedIds(before)).toEqual([task.id]);
    expect(await changedIds(new Date(Date.now() + 1000))).toEqual([]);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).updatedAt).toEqual(OLD);
  });

  test('子の記録で親を返す', async () => {
    const parent = await oldTask();
    const child = await oldTask('in-progress', parent.id);
    await stageStarted(child.id, 'push');

    expect(await changedIds(OLD)).toEqual([parent.id]);
  });

  test('段の記録でないイベントは差分にしない', async () => {
    const task = await oldTask();
    await db.timelineEvent.create({
      data: { eventType: 'task_completed', correlationId: `task-${task.id}` },
    });

    expect(await changedIds(OLD)).toEqual([]);
  });

  test('再起動の掃除で中断した段のタスクが返る', async () => {
    const task = await oldTask();
    await stageStarted(task.id, 'push', 'earlier-boot');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const boundary = new Date();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await changedIds(boundary)).toEqual([]);

    expect(await sweepInterruptedStages()).toBe(1);
    expect(await changedIds(boundary)).toEqual([task.id]);
  });
});
