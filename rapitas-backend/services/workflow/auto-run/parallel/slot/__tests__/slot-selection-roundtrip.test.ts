/**
 * slot-selection-roundtrip.test
 *
 * Task 1574 against a real SQLite database: a task held for want of a slot
 * must not stop selection. With a concurrency limit of 1 and 2 the real slot
 * counting and next-task selection still pick it once a slot is free, the real
 * dequeue takes its item and the real gate lets the implementer start. The
 * other readers of queued items ignore it while it waits.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-slot-roundtrip-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../../../../config/database', () => ({ prisma: db }));
mock.module('../../../../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../../../../../config');
mock.module('../../../../../../config', () => ({
  ...realConfig,
  prisma: db,
  createLogger: () => logger,
}));
mock.module('../../../../../observability', () => ({
  logCycleEvent: () => {},
  getCycleLogFilePath: () => '',
}));
// Environment-dependent holds (host CPU, calendar, gh, self-restart) are not under test.
mock.module('../../../auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: () => {} }));
mock.module('../../../auto-run-advance-gates', () => ({
  peekCalendarHold: async () => false,
  peekMergeBarrierHold: () => false,
  checkResourceContentionGate: async () => false,
  checkCalendarSlotGate: async () => false,
  checkMergeBarrierGate: () => false,
}));
mock.module('../../../open-pr-files-cache', () => ({
  getOpenAutoPrsForTheme: async () => [],
  getOpenAutoPrsForRepository: async () => [],
  getPrChangedFiles: async () => [],
}));
mock.module('../../../dev-restart-on-dry', () => ({ maybeRestartForUpdate: async () => false }));
// The real selection and dequeue must not see the running backend's restart wait.
(await import('../../../../../../tests/helpers/isolate-restart-wait')).isolateRestartWait();

const { selectAndEnqueueNextTask } = await import('../../../auto-run-advance-select');
const { getGlobalAutoRunActiveCount } = await import('../../../auto-run-global-active-count');
const { countGlobalActiveSlots } = await import('../../global-active-slots');
const { releaseThemeSlot } = await import('../../theme-active-set');
const { loadRepositoryPeerActiveTasks } = await import('../../repository-peers');
const { tryDequeueCandidate } = await import('../../../../queue-dequeue-candidate');
const { resolveQueuedWaiters } = await import('../../../../queue-starvation-waiters');
const { countDispatchableQueued } =
  await import('../../../../../scheduling/auto-restart-merged-code/dispatchable-queue-depth');
const { guardParallelRecheck } = await import('../../recheck/recheck-gate');
const { resetRecheckHoldState } = await import('../../recheck/recheck-state');
const { buildParkResult } = await import('../../parked-mark');

const envBefore = {
  global: process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY,
  theme: process.env.AUTO_RUN_THEME_MAX_CONCURRENCY,
};

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterAll(async () => {
  restoreEnv('AUTO_RUN_GLOBAL_MAX_CONCURRENCY', envBefore.global);
  restoreEnv('AUTO_RUN_THEME_MAX_CONCURRENCY', envBefore.theme);
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

let themeId = 0;
let headId = 0;
let waitingId = 0;

async function newTask(title: string, file: string, theme = themeId): Promise<number> {
  const task = await db.task.create({
    data: { title, themeId: theme, status: 'in-progress', workflowStatus: 'plan_approved' },
  });
  const content = `# plan\n- \`${file}\`\n`;
  await db.workflowFile.create({
    data: { taskId: task.id, fileType: 'plan', content, sha256: 'x', sizeBytes: content.length },
  });
  return task.id;
}

const newTheme = async (name: string) =>
  (await db.theme.create({ data: { name, isDevelopment: true, workingDirectory: '/repo' } })).id;

const advanceImplementer = (taskId: number) =>
  guardParallelRecheck(
    taskId,
    { role: 'implementer', nextStatus: 'in_progress' } as never,
    { themeId, theme: { workingDirectory: null } },
    'plan_approved' as never,
    'standard',
  );

const itemOf = (taskId: number) => db.workflowQueueItem.findFirstOrThrow({ where: { taskId } });

const select = async () =>
  selectAndEnqueueNextTask(
    db as never,
    themeId,
    'priority',
    await getGlobalAutoRunActiveCount(db as never),
    new Map(),
  );

async function dequeue(taskId: number) {
  const item = await itemOf(taskId);
  return tryDequeueCandidate({ ...item, dependencies: item.dependencies ?? '[]' } as never, 4);
}

beforeEach(async () => {
  resetRecheckHoldState();
  await db.workflowFile.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  themeId = await newTheme('t');
  headId = await newTask('head', 'src/alpha/a.ts');
  waitingId = await newTask('waiting', 'lib/beta/b.ts');
  await db.workflowQueueItem.create({
    data: { taskId: headId, themeId, status: 'running', currentPhase: 'plan_approved' },
  });
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: headId },
  });
});

describe.each([1, 2])('concurrency limit %i', (limit) => {
  beforeEach(() => {
    process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY = String(limit);
    process.env.AUTO_RUN_THEME_MAX_CONCURRENCY = String(limit);
  });

  test('a held task takes no slot, is selected when one is free and then starts', async () => {
    const held = await advanceImplementer(waitingId);
    expect(held.done).toBe(true);
    expect(await itemOf(waitingId)).toMatchObject({ status: 'queued', themeId });
    expect(await getGlobalAutoRunActiveCount(db as never)).toBe(1);
    expect(await countGlobalActiveSlots(db as never)).toBe(1);
    // The runner leaves it alone instead of dequeuing and re-queuing it.
    expect(await dequeue(waitingId)).toBeNull();

    if (limit === 1) {
      await select();
      expect((await db.themeAutoRun.findFirstOrThrow()).currentTaskId).toBe(headId);
      await db.task.update({ where: { id: headId }, data: { status: 'done' } });
      await db.workflowQueueItem.updateMany({
        where: { taskId: headId },
        data: { status: 'completed' },
      });
      await releaseThemeSlot(db as never, themeId, headId, 'completed');
      expect(await countGlobalActiveSlots(db as never)).toBe(0);
    }

    await select();
    const run = await db.themeAutoRun.findFirstOrThrow();
    if (limit === 1) expect(run.currentTaskId).toBe(waitingId);
    else expect(run.companionTasksJson).toContain(`"taskId":${waitingId}`);
    expect(await db.workflowQueueItem.count({ where: { taskId: waitingId } })).toBe(1);

    expect(await dequeue(waitingId)).toMatchObject({ status: 'running' });
    expect(await advanceImplementer(waitingId)).toEqual({ done: false });
  });
});

describe('other readers of queued items', () => {
  test('a waiting item is not a peer, not starved work and does not hold a restart', async () => {
    const otherTheme = await newTheme('other');
    await db.themeAutoRun.create({
      data: { themeId: otherTheme, enabled: true, status: 'running', currentTaskId: null },
    });
    await advanceImplementer(waitingId);

    const peers = await loadRepositoryPeerActiveTasks(db as never, otherTheme);
    expect(peers.map((p) => p.taskId)).toEqual([headId]);
    expect(await resolveQueuedWaiters(1)).toEqual({ working: false, dispatchable: 0 });
    expect(await countDispatchableQueued(db as never, false)).toBe(0);
  });

  // Task 1690: the item is both slot-waiting and parked; subtracting it twice
  // would hide the runnable item beside it.
  test('a parked slot-waiter is excluded once, beside a runnable item', async () => {
    await advanceImplementer(waitingId);
    const result = buildParkResult({
      kind: 'recheck',
      peerTaskIds: [headId],
      peerPrNumbers: [],
      files: ['lib/beta/b.ts'],
      since: new Date().toISOString(),
      until: null,
      reason: 'waiting for a peer',
    });
    await db.workflowQueueItem.updateMany({ where: { taskId: waitingId }, data: { result } });
    await db.workflowQueueItem.updateMany({
      where: { taskId: headId },
      data: { status: 'queued' },
    });
    expect(await countDispatchableQueued(db as never, false)).toBe(1);
    expect(await resolveQueuedWaiters(2)).toEqual({ working: false, dispatchable: 1 });
  });

  test('a queued item that holds its slot is still counted', async () => {
    await db.workflowQueueItem.updateMany({
      where: { taskId: headId },
      data: { status: 'queued' },
    });
    expect(await getGlobalAutoRunActiveCount(db as never)).toBe(1);
    expect(await countDispatchableQueued(db as never, false)).toBe(1);
  });
});
