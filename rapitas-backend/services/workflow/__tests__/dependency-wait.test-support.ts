/**
 * dependency-wait.test-support
 *
 * Task 1785: a real SQLite queue, the real item loop and the real prerequisite
 * refusal, shared by the dependency-wait tests. Each shape is one way a queue
 * item can look when a prerequisite is added to its task.
 */
import { mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient as PostgresClient } from '../../../generated/prisma-postgres';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';
import type { ItemLoopDeps } from '../workflow-runner-item-loop';
import type { QueueItem } from '../workflow-queue.types';
import type { WorkflowAdvanceResult } from '../workflow-types';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-dependency-wait-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
export const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  transactionOptions: { maxWait: 15_000, timeout: 20_000 },
});
export const pg = db as unknown as PostgresClient;

mock.module('../../../config/database', () => ({ prisma: db }));
const config = await import('../../../config');
mock.module('../../../config', () => ({ ...config, prisma: db }));
mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
const restartWait = await import('../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));
const lifecycle = await import('../auto-run/auto-run-lifecycle');
mock.module('../auto-run/auto-run-lifecycle', () => ({
  ...lifecycle,
  broadcastAutoRunUpdateImpl: () => {},
}));

const { WorkflowQueueService } = await import('../workflow-queue');
const { runItemPhaseLoop } = await import('../workflow-runner-item-loop');
const { settleHeldOrFailedAdvance } = await import('../workflow-runner-hold-result');
const { claimOf } = await import('../workflow-runner-item-claim');
const { guardQueueWrites } = await import('../workflow-runner-queue-guard');
const { refuseWhilePrerequisitesOpen } = await import('../workflow-prerequisites-gate');
const { enqueueAutoRunCiRepair } = await import('../auto-run/ci-wait/ci-repair-admission');
export const queue = WorkflowQueueService.getInstance();

export const PHASE = 'plan_approved';

export interface Fixture {
  themeId: number;
  /** The task that gets a prerequisite added. */
  taskId: number;
  /** Its unfinished prerequisite, in the same theme. */
  prerequisiteId: number;
  itemId: number;
}

export async function closeDb(): Promise<void> {
  await db.$disconnect();
  const actual = realpathSync(dir);
  const temp = realpathSync(tmpdir());
  if (actual.toLowerCase().startsWith(temp.toLowerCase() + '\\') || actual.startsWith(temp + '/'))
    rmSync(dir, { recursive: true, force: true });
}

/**
 * Clear what dequeue and selection read globally. Tasks and themes stay: every case seeds a new
 * theme, so earlier rows have no queue item or auto-run left to act on.
 */
export async function resetDb(): Promise<void> {
  queue.setMaxConcurrency(1);
  await db.agentSession.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
}

export const itemRow = (id: number) => db.workflowQueueItem.findUniqueOrThrow({ where: { id } });
export const taskRow = (id: number) => db.task.findUniqueOrThrow({ where: { id } });
export const head = async (themeId: number) =>
  (await db.themeAutoRun.findFirstOrThrow({ where: { themeId } })).currentTaskId;
export const setHead = (themeId: number, taskId: number | null) =>
  db.themeAutoRun.updateMany({ where: { themeId }, data: { currentTaskId: taskId } });

let seededThemes = 0;

async function seedTasks(workflowStatus: string) {
  const { id: themeId } = await db.theme.create({
    data: { name: `依存待ちの検証 ${++seededThemes}`, workingDirectory: dir },
  });
  const task = await db.task.create({
    data: { themeId, title: '待つタスク', status: 'in-progress', workflowStatus },
  });
  const prerequisite = await db.task.create({
    data: { themeId, title: '先に終わらせるタスク', status: 'todo' },
  });
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: task.id },
  });
  return { themeId, taskId: task.id, prerequisiteId: prerequisite.id };
}

async function enqueued(options: { themeId?: number } = {}): Promise<Fixture> {
  const seeded = await seedTasks(PHASE);
  const item = await queue.enqueue({
    taskId: seeded.taskId,
    themeId: 'themeId' in options ? options.themeId : seeded.themeId,
  });
  return { ...seeded, itemId: item.id };
}

/** The shape of task 1628: a CI repair admission at priority 60 holding the slot. */
async function ciRepair(): Promise<Fixture> {
  const seeded = await seedTasks('verify_done');
  await enqueueAutoRunCiRepair(pg, seeded.taskId, seeded.themeId, PHASE, 1, { attempt: 1 });
  const item = await db.workflowQueueItem.findFirstOrThrow({ where: { taskId: seeded.taskId } });
  return { ...seeded, itemId: item.id };
}

async function continuation(): Promise<Fixture> {
  const fixture = await enqueued({ themeId: undefined });
  await db.workflowQueueItem.update({
    where: { id: fixture.itemId },
    data: {
      themeId: fixture.themeId,
      currentPhase: PHASE,
      result: JSON.stringify({ ciRepairContinuation: { phase: PHASE, transitionId: 1 } }),
    },
  });
  return fixture;
}

const normal = async () => {
  const seeded = await seedTasks(PHASE);
  const item = await queue.enqueue({ taskId: seeded.taskId, themeId: seeded.themeId });
  return { ...seeded, itemId: item.id };
};

/** One way a waiting item can look. */
export interface Shape {
  name: string;
  setup: () => Promise<Fixture>;
  /** Runs between the claim and the refusal. */
  before?: (fixture: Fixture) => Promise<unknown>;
  /** The park write throws. */
  failPark?: boolean;
}

const loseSlot = (f: Fixture) => setHead(f.themeId, null);

/** A verify-repair receipt for the task row as it is now. */
export async function writeRepairReceipt(f: Fixture): Promise<void> {
  const task = await taskRow(f.taskId);
  const repairResume = {
    updatedAt: task.updatedAt.toISOString(),
    workflowStatus: PHASE,
    executionId: null,
  };
  await db.workflowQueueItem.update({
    where: { id: f.itemId },
    data: { result: JSON.stringify({ repairResume }) },
  });
}

export const SHAPES: Shape[] = [
  { name: 'A1 CI 修正の受付 priority 60', setup: ciRepair },
  { name: 'A2 ciRepairContinuation を持つ項目', setup: continuation },
  { name: 'A3 themeId の無い項目', setup: () => enqueued({ themeId: undefined }) },
  { name: 'A4 拒否の前に枠を失った通常項目', setup: normal, before: loseSlot },
  { name: 'A5 枠を失った CI 修正の受付', setup: ciRepair, before: loseSlot },
  { name: 'A6 repairResume を持ち park できない項目', setup: normal, before: writeRepairReceipt },
  { name: 'A7 park の書き込みが例外', setup: normal, failPark: true },
  { name: 'A8 テーマ枠を持つ通常項目', setup: normal },
];

export const addDependency = (f: { taskId: number; prerequisiteId: number }) =>
  db.taskDependency.create({ data: { taskId: f.taskId, dependsOnTaskId: f.prerequisiteId } });

/** The refusal the preflight returns, from the real gate. */
async function refusal(taskId: number): Promise<WorkflowAdvanceResult> {
  const waiting = await refuseWhilePrerequisitesOpen(taskId, 'implementer', PHASE);
  if (!waiting) throw new Error('the prerequisite is not open');
  return { ...waiting, holdKind: 'dependency' };
}

/** Run one claimed item to its settled state with the given advance result. */
export async function runClaimed(
  fixture: Fixture,
  item: QueueItem,
  advance: () => Promise<WorkflowAdvanceResult>,
): Promise<void> {
  const deps = {
    queue,
    orchestrator: { advanceWorkflow: advance },
    broadcastItemUpdate: () => {},
    logPhaseTransition: async () => {},
  } as unknown as ItemLoopDeps;
  await runItemPhaseLoop(
    deps,
    item,
    { currentPhase: item.currentPhase } as never,
    new AbortController(),
  );
}

/** Settle with a client whose park write throws (the item loop cannot inject one). */
async function settleWithFailingPark(fixture: Fixture, item: QueueItem): Promise<void> {
  const prisma = {
    task: db.task,
    themeAutoRun: db.themeAutoRun,
    workflowTransition: db.workflowTransition,
    workflowQueueItem: {
      findFirst: (args: never) => db.workflowQueueItem.findFirst(args),
      updateMany: async () => {
        throw new Error('park の保存失敗');
      },
    },
  } as unknown as PostgresClient;
  await settleHeldOrFailedAdvance(
    {
      queue: guardQueueWrites(queue, claimOf(item), fixture.taskId, () => PHASE),
      item,
      currentStatus: PHASE,
      broadcast: () => {},
    },
    await refusal(fixture.taskId),
    { prisma },
  );
}

/**
 * Dequeue and settle up to `rounds` times.
 *
 * @returns How often the waiting item was claimed / 取得できた回数
 */
export async function attempt(shape: Shape, fixture: Fixture, rounds = 5): Promise<number> {
  let claimed = 0;
  for (let round = 0; round < rounds; round++) {
    const item = await queue.dequeue();
    if (!item) continue;
    if (item.id !== fixture.itemId) throw new Error(`unexpected item ${item.id}`);
    claimed++;
    if (shape.failPark) {
      await shape.before?.(fixture);
      await settleWithFailingPark(fixture, item);
    } else {
      await runClaimed(fixture, item, async () => {
        await shape.before?.(fixture);
        return refusal(fixture.taskId);
      });
    }
  }
  return claimed;
}
