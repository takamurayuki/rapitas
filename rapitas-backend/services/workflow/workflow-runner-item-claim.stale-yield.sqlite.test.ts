/**
 * workflow-runner-item-claim.stale-yield.sqlite.test
 *
 * Task 1711: a `resuming` ciRepairYield whose phase the task has already passed (plan_approved
 * mark, task now in_progress) blocked every acquisition forever. These tests run the real
 * claimAdvance on a real SQLite queue.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import type { WorkflowAdvanceResult } from './workflow-types';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-stale-yield-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  transactionOptions: { maxWait: 15_000, timeout: 20_000 },
});

mock.module('../../config/database', () => ({ prisma: db }));
const config = await import('../../config');
mock.module('../../config', () => ({ ...config, prisma: db }));
mock.module('../observability', () => ({ logCycleEvent: () => {} }));

const { claimAdvance, claimOf } = await import('./workflow-runner-item-claim');
const { resumedPhase } = await import('./auto-run/ci-wait/ci-repair-handoff');

afterAll(async () => {
  await db.$disconnect();
  const actual = realpathSync(dir);
  const temp = realpathSync(tmpdir());
  if (actual.toLowerCase().startsWith(temp.toLowerCase() + '\\') || actual.startsWith(temp + '/'))
    rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  resumed.length = 0;
  await db.workflowQueueItem.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
}, 30_000);

// Records whether the advance ran inside a resumed phase (the mark was consumed, not discarded).
const resumed: boolean[] = [];
const orchestrator = {
  advanceWorkflow: async (): Promise<WorkflowAdvanceResult> => ({
    success: (resumed.push(resumedPhase.getStore() !== undefined), true),
    role: 'implementer',
    status: 'in_progress',
  }),
};

type Seed = { repairStatus: string; yieldPhase: string; state?: 'parked' | 'resuming' };

/** A running victim item carrying a yield mark, plus the repair item it yielded to. */
async function seed({ repairStatus, yieldPhase, state = 'resuming' }: Seed) {
  const { id: themeId } = await db.theme.create({ data: { name: '譲り', workingDirectory: dir } });
  const task = await db.task.create({
    data: { themeId, title: '譲ったタスク', status: 'in-progress', workflowStatus: 'in_progress' },
  });
  const repairTask = await db.task.create({ data: { themeId, title: '直しのタスク' } });
  const repair = await db.workflowQueueItem.create({
    data: { taskId: repairTask.id, themeId, status: repairStatus },
  });
  const victim = await db.workflowQueueItem.create({
    data: { taskId: task.id, themeId, status: 'running', startedAt: new Date() },
  });
  const entry = {
    repairItemId: repair.id,
    victimItemId: victim.id,
    transitionId: 7,
    requestedAt: new Date().toISOString(),
    state,
    phase: yieldPhase,
    worktree: null,
  };
  const result = JSON.stringify({ ciRepairYield: entry });
  const item = await db.workflowQueueItem.update({ where: { id: victim.id }, data: { result } });
  return { item, taskId: task.id, result };
}

async function acquire(fixture: Awaited<ReturnType<typeof seed>>, status = 'in_progress') {
  const advancer = await claimAdvance(orchestrator, claimOf(fixture.item), fixture.taskId, status);
  return advancer.advanceWorkflow(fixture.taskId, 'dummy' as never, undefined as never);
}

const resultOf = async (id: number) =>
  JSON.parse((await db.workflowQueueItem.findUniqueOrThrow({ where: { id } })).result ?? '{}');

test('AC1-main: 段階が進んだ印は譲り先の完了後に破棄され、今の段階から進む', async () => {
  const fixture = await seed({ repairStatus: 'completed', yieldPhase: 'plan_approved' });
  const outcome = await acquire(fixture);
  expect(outcome.skipped).toBeUndefined();
  const result = await resultOf(fixture.item.id);
  expect(result.ciRepairYield).toBeUndefined();
  expect(result.ciRepairBoundaryPhase).toBe('in_progress');
  expect(resumed).toEqual([false]); // plain acquisition: the stale mark's worktree is not used
});

test('AC1-boundary: 印より前の段階に戻っていても、譲り先が完了していれば破棄して進む', async () => {
  const fixture = await seed({ repairStatus: 'completed', yieldPhase: 'in_progress' });
  expect((await acquire(fixture, 'plan_approved')).skipped).toBeUndefined();
  expect((await resultOf(fixture.item.id)).ciRepairYield).toBeUndefined();
});

test('AC1-duplicate: 破棄のあと同じ項目をもう一度取得しても進む', async () => {
  const fixture = await seed({ repairStatus: 'completed', yieldPhase: 'plan_approved' });
  await acquire(fixture);
  const again = await acquire(fixture);
  expect(again.skipped).toBeUndefined();
});

test('AC2-main: 譲り先が未完了なら見送り、印は残る（取り出しを繰り返しても同じ）', async () => {
  for (const repairStatus of ['queued', 'running']) {
    await db.workflowQueueItem.deleteMany();
    await db.task.deleteMany();
    await db.theme.deleteMany();
    const fixture = await seed({ repairStatus, yieldPhase: 'plan_approved' });
    expect((await acquire(fixture)).skipped).toBe(true);
    expect((await acquire(fixture)).skipped).toBe(true);
    expect((await resultOf(fixture.item.id)).ciRepairYield.phase).toBe('plan_approved');
  }
});

test('AC3-main: 段階が一致する普通の再開は印を破棄せず、従来どおり再開される', async () => {
  const fixture = await seed({ repairStatus: 'completed', yieldPhase: 'in_progress' });
  const outcome = await acquire(fixture);
  expect(outcome.skipped).toBeUndefined();
  expect(resumed).toEqual([true]);
  const result = await resultOf(fixture.item.id);
  expect(result.ciRepairYield.state).toBe('resuming');
  expect(result.ciRepairBoundaryPhase).toBeUndefined();
});

test('AC1-boundary: parked の不一致は破棄せず見送る', async () => {
  const fixture = await seed({
    repairStatus: 'completed',
    yieldPhase: 'plan_approved',
    state: 'parked',
  });
  expect((await acquire(fixture)).skipped).toBe(true);
  expect((await resultOf(fixture.item.id)).ciRepairYield.state).toBe('parked');
});

test('AC1-ordering: 読み取り後に result が変わっていれば破棄せず見送る', async () => {
  const fixture = await seed({ repairStatus: 'completed', yieldPhase: 'plan_approved' });
  const { discardStaleYield } = await import('./auto-run/ci-wait/ci-repair-stale-yield');
  const { yieldOf } = await import('./auto-run/ci-wait/ci-repair-handoff');
  const stale = { ...fixture.item, result: fixture.result };
  await db.workflowQueueItem.update({
    where: { id: fixture.item.id },
    data: { result: JSON.stringify({ ...JSON.parse(fixture.result), other: 1 }) },
  });
  const discarded = await db.$transaction((tx) =>
    discardStaleYield(tx, claimOf(fixture.item), stale, yieldOf(stale)!, 'in_progress'),
  );
  expect(discarded).toBe(false);
  expect((await resultOf(fixture.item.id)).ciRepairYield).toBeDefined();
});

test('AC1-read_failure: 譲り先の行が無ければ破棄せず見送る', async () => {
  const fixture = await seed({ repairStatus: 'completed', yieldPhase: 'plan_approved' });
  await db.workflowQueueItem.deleteMany({ where: { id: { not: fixture.item.id } } });
  expect((await acquire(fixture)).skipped).toBe(true);
  expect((await resultOf(fixture.item.id)).ciRepairYield).toBeDefined();
});
