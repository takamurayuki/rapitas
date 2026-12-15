/**
 * workflow-runner-hold-park.sqlite.test
 *
 * Task 1700: every acquisition writes `ciRepairBoundaryPhase` into the queue
 * item's `result` (claimAdvance), so the park of task 1600 never ran in
 * production. These tests go through the real claim on a real SQLite queue: a
 * held item must give its theme slot back and keep the claim's value.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import type { ItemLoopDeps } from './workflow-runner-item-loop';
import type { WorkflowAdvanceResult } from './workflow-types';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-hold-park-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  transactionOptions: { maxWait: 15_000, timeout: 20_000 },
});
const released: number[] = [];

mock.module('../../config/database', () => ({ prisma: db }));
const config = await import('../../config');
mock.module('../../config', () => ({ ...config, prisma: db }));
mock.module('../observability', () => ({ logCycleEvent: () => {} }));
const restartWait = await import('../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));
const lifecycle = await import('./auto-run/auto-run-lifecycle');
mock.module('./auto-run/auto-run-lifecycle', () => ({
  ...lifecycle,
  broadcastAutoRunUpdateImpl: (themeId: number) => released.push(themeId),
}));

const { WorkflowQueueService } = await import('./workflow-queue');
const { runItemPhaseLoop } = await import('./workflow-runner-item-loop');
const { settleHeldOrFailedAdvance } = await import('./workflow-runner-hold-result');
const { claimOf } = await import('./workflow-runner-item-claim');
const { guardQueueWrites } = await import('./workflow-runner-queue-guard');
const { readParkedItems } = await import('./auto-run/parallel/parked-item');
const { claimReleasedParked } = await import('./auto-run/parallel/parked-selection');
const queue = WorkflowQueueService.getInstance();

const BOUNDARY = JSON.stringify({ ciRepairBoundaryPhase: 'plan_approved' });
const pg = db as unknown as PostgresClient;

afterAll(async () => {
  await db.$disconnect();
  const actual = realpathSync(dir);
  const temp = realpathSync(tmpdir());
  if (actual.toLowerCase().startsWith(temp.toLowerCase() + '\\') || actual.startsWith(temp + '/'))
    rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  released.length = 0;
  queue.setMaxConcurrency(1);
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
}, 30_000);

async function seed() {
  const { id: themeId } = await db.theme.create({
    data: { name: '保留の検証', workingDirectory: dir },
  });
  const make = (title: string) =>
    db.task.create({
      data: { themeId, title, status: 'in-progress', workflowStatus: 'plan_approved' },
    });
  const task = await make('保留されるタスク');
  const peer = await make('相手のタスク');
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: task.id },
  });
  const waiting = await queue.enqueue({ taskId: task.id, themeId });
  const item = await queue.dequeue();
  expect(item?.id).toBe(waiting.id);
  return { themeId, taskId: task.id, peerId: peer.id, item: item! };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

const recheckHeld = (peerId: number): WorkflowAdvanceResult => ({
  success: true,
  skipped: true,
  role: 'implementer',
  status: 'plan_approved',
  held: `parallel re-check waits on task ${peerId} (file_overlap: a.ts)`,
  holdKind: 'recheck',
  holdPeerTaskIds: [peerId],
});

const itemRow = (id: number) => db.workflowQueueItem.findUniqueOrThrow({ where: { id } });
const head = async (themeId: number) =>
  (await db.themeAutoRun.findFirstOrThrow({ where: { themeId } })).currentTaskId;
const parkedTransitions = () =>
  db.workflowTransition.count({ where: { cause: 'theme_slot_parked' } });

/** Run the real item loop; `before` runs between the claim and the held result. */
async function runHeld(fixture: Fixture, before: () => Promise<void> = async () => {}) {
  const atAdvance: Array<string | null> = [];
  const deps = {
    queue,
    orchestrator: {
      advanceWorkflow: async () => {
        atAdvance.push((await itemRow(fixture.item.id)).result);
        await before();
        return recheckHeld(fixture.peerId);
      },
    },
    broadcastItemUpdate: () => {},
    logPhaseTransition: async () => {},
  } as unknown as ItemLoopDeps;
  await runItemPhaseLoop(
    deps,
    fixture.item,
    { currentPhase: fixture.item.currentPhase } as never,
    new AbortController(),
  );
  // The claim must have written its mark, or this test does not cover the defect.
  expect(atAdvance).toEqual([BOUNDARY]);
}

const settle = (fixture: Fixture, prisma: PostgresClient = pg) =>
  settleHeldOrFailedAdvance(
    {
      queue: guardQueueWrites(queue, claimOf(fixture.item), fixture.taskId, () => 'plan_approved'),
      item: fixture.item,
      currentStatus: 'plan_approved',
      broadcast: () => {},
    },
    recheckHeld(fixture.peerId),
    { prisma },
  );

test('S1: 取得の経路で保留された項目は park し、枠を手放す', async () => {
  const fixture = await seed();
  await runHeld(fixture);

  const row = await itemRow(fixture.item.id);
  expect(await head(fixture.themeId)).toBeNull();
  expect(row.status).toBe('queued');
  expect(row.result?.startsWith('{"parked":')).toBe(true);
  expect(JSON.parse(row.result!)).toMatchObject({
    parked: { kind: 'recheck', peerTaskIds: [fixture.peerId] },
    ciRepairBoundaryPhase: 'plan_approved',
  });
  expect(await parkedTransitions()).toBe(1);
  expect(released).toEqual([fixture.themeId]);
  expect(await db.task.findUniqueOrThrow({ where: { id: fixture.taskId } })).toMatchObject({
    status: 'in-progress',
    workflowStatus: 'plan_approved',
  });
}, 30_000);

test('S2: park を解くと取得の印が残り、同じ項目を再び取得できる', async () => {
  const fixture = await seed();
  await runHeld(fixture);

  const [parked] = await readParkedItems(pg, [fixture.taskId], fixture.themeId);
  expect(parked).toBeDefined();
  expect(await claimReleasedParked(pg, parked!, 'plan_approved')).toBe(true);

  expect((await itemRow(fixture.item.id)).result).toBe(BOUNDARY);
  await db.themeAutoRun.updateMany({
    where: { themeId: fixture.themeId },
    data: { currentTaskId: fixture.taskId },
  });
  expect((await queue.dequeue())?.id).toBe(fixture.item.id);
}, 30_000);

test('S3: 枠を持たないタスクは印を解き、取得の印を残して再キューする', async () => {
  const fixture = await seed();
  await runHeld(fixture, async () => {
    await db.themeAutoRun.updateMany({
      where: { themeId: fixture.themeId },
      data: { currentTaskId: fixture.peerId },
    });
  });

  expect(await itemRow(fixture.item.id)).toMatchObject({ status: 'queued', result: BOUNDARY });
  expect(await head(fixture.themeId)).toBe(fixture.peerId);
  expect(await parkedTransitions()).toBe(0);
}, 30_000);

test.each([
  ['admission の併存', { ciRepairBoundaryPhase: 'plan_approved', ciRepairAdmission: { id: 1 } }],
  ['yield の併存', { ciRepairBoundaryPhase: 'plan_approved', ciRepairYield: { id: 1 } }],
  ['continuation', { ciRepairContinuation: { taskId: 1 } }],
])(
  'S4: %s を持つ項目も park し、状態を残す（task 1877）',
  async (_name, state) => {
    const fixture = await seed();
    await db.workflowQueueItem.update({
      where: { id: fixture.item.id },
      data: { result: JSON.stringify(state) },
    });

    expect(await settle(fixture)).toBe(true);

    const row = await itemRow(fixture.item.id);
    expect(row.result?.startsWith('{"parked":')).toBe(true);
    expect(JSON.parse(row.result!)).toMatchObject(state);
    expect(await head(fixture.themeId)).toBeNull();
    expect(await parkedTransitions()).toBe(1);
  },
  30_000,
);

test.each([['未知のキーの併存', { ciRepairBoundaryPhase: 'plan_approved', repairResume: {} }]])(
  'S4b: %s を持つ項目は park しない',
  async (_name, state) => {
    const fixture = await seed();
    const stored = JSON.stringify(state);
    await db.workflowQueueItem.update({
      where: { id: fixture.item.id },
      data: { result: stored },
    });

    expect(await settle(fixture)).toBe(true);

    expect((await itemRow(fixture.item.id)).result).toBe(stored);
    expect(await head(fixture.themeId)).toBe(fixture.taskId);
    expect(await parkedTransitions()).toBe(0);
  },
  30_000,
);

test('S5: 読み取り後に受付が書かれたら park せず、値を残して再キューする', async () => {
  const fixture = await seed();
  const where = { id: fixture.item.id };
  await db.workflowQueueItem.update({ where, data: { result: BOUNDARY } });
  const raced = JSON.stringify({
    ciRepairBoundaryPhase: 'plan_approved',
    ciRepairAdmission: { id: 1 },
  });
  let reads = 0;
  const model = {
    findFirst: async (args: never) => {
      const row = await db.workflowQueueItem.findFirst(args);
      if (reads++ === 0) await db.workflowQueueItem.update({ where, data: { result: raced } });
      return row;
    },
    updateMany: (args: never) => db.workflowQueueItem.updateMany(args),
  };

  expect(await settle(fixture, { workflowQueueItem: model } as unknown as PostgresClient)).toBe(
    true,
  );

  expect(await itemRow(fixture.item.id)).toMatchObject({ status: 'queued', result: raced });
  expect(await head(fixture.themeId)).toBe(fixture.taskId);
  expect(await parkedTransitions()).toBe(0);
}, 30_000);
