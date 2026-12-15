/**
 * workflow-stage-limit.test-harness
 *
 * Shared setup of the task 1824 integration tests: the real path on a real SQLite file,
 * WorkflowRunner -> WorkflowOrchestrator -> stage limit -> runner error settlement. Only the BODY
 * of each preparation stage and the agent spawn are replaced, so a stage can be made to hang. The
 * stage limit is expired by the test, never by elapsed time, so a loaded machine cannot reorder it.
 * Import it from a test file run with --isolate; it holds no test of its own.
 */
import { afterAll, beforeEach, expect, mock, setDefaultTimeout } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

// The real path (SQLite, runner, the runner's 1s pause between phases) passed bun's 5s default
// on a loaded machine; a cut test then asserted against the next test's rows.
setDefaultTimeout(60_000);
// Never elapses by itself; its value also identifies the limit timers among all timers.
export const STAGE_LIMIT_MS = 86_399_999;
const realTimers = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
export const armedLimits = new Map<unknown, () => void>();
globalThis.setTimeout = ((fn: () => void, ms?: number) => {
  const handle = realTimers.set(fn, ms);
  if (ms === STAGE_LIMIT_MS) armedLimits.set(handle, fn);
  return handle;
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
  armedLimits.delete(handle);
  realTimers.clear(handle);
}) as typeof clearTimeout;

/** Let the single armed stage limit elapse now. */
export function expireStageLimit(): void {
  expect(armedLimits.size).toBe(1);
  const [[handle, fire]] = [...armedLimits];
  clearTimeout(handle as ReturnType<typeof setTimeout>);
  fire();
}
const dir = mkdtempSync(join(tmpdir(), 'rapitas-stage-limit-'));
const originalEnv = {
  dataDir: process.env.RAPITAS_DATA_DIR,
  limit: process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS,
};
process.env.RAPITAS_DATA_DIR = dir;
process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS = String(STAGE_LIMIT_MS);
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
// NOTE: Prisma's 5s interactive-transaction default expires on a loaded machine; the runner then
// withdraws fail-closed and leaves the item `running`, which is not what these tests measure.
export const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  transactionOptions: { maxWait: 60_000, timeout: 60_000 },
});

const logger = { info() {}, debug() {}, warn() {}, error() {} };
/**
 * `updateMany` the code under test calls outside a transaction; a test may replace the next one.
 * NOTE: spyOn does not stick on a Prisma model delegate, so the client handed out is wrapped.
 */
export const directQueueWrite = mock(
  (args: Parameters<typeof db.workflowQueueItem.updateMany>[0]) =>
    db.workflowQueueItem.updateMany(args),
);
const queueItems = new Proxy(db.workflowQueueItem, {
  get: (target, key) => (key === 'updateMany' ? directQueueWrite : Reflect.get(target, key)),
});
const appDb = new Proxy(db, {
  get(target, key) {
    if (key === 'workflowQueueItem') return queueItems;
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
mock.module('../../config/database', () => ({ prisma: appDb }));
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => join(dir, 'backend.log'),
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../config');
mock.module('../../config', () => ({ ...realConfig, prisma: appDb, createLogger: () => logger }));
mock.module('./workflow-runner-events', () => ({
  logPhaseTransition: async () => {},
  broadcastRunnerStatus: () => {},
  broadcastItemUpdate: () => {},
}));
// No worker process and no main-process agent exist in this test.
const noAgents = {
  isInShutdown: () => false,
  getActiveExecutions: () => [],
  getActiveExecutionIdsAsync: async () => [],
  getActiveExecutionInfosAsync: async () => [],
};
mock.module('../core/orchestrator-instance', () => ({
  orchestrator: noAgents,
  workerManager: noAgents,
  setServerStopCallback: () => {},
  stopServer: async () => {},
}));
mock.module('../agents/agent-orchestrator', () => ({
  AgentOrchestrator: { getInstance: () => ({ getActiveAgentInfos: () => [] }) },
  createOrchestrator: () => ({ getActiveAgentInfos: () => [] }),
}));

/** What each replaced stage body does; absent = finishes at once. */
export const stageBody = new Map<string, () => Promise<unknown>>();
const run = async (stage: string) => void (await stageBody.get(stage)?.());
export const transition = { role: 'implementer', nextStatus: 'in_progress', outputFile: null };
let agentRun: () => Promise<unknown> = async () => {};
/** Replace what the spawned agent does until the next test. */
export function setAgentRun(next: () => Promise<unknown>): void {
  agentRun = next;
}
export const agentSpawn = mock(async () => {
  await agentRun();
  await db.task.updateMany({ where: {}, data: { status: 'done', workflowStatus: 'completed' } });
  return { success: true, role: 'implementer', status: 'completed' };
});

async function replace(path: string, exports: Record<string, unknown>): Promise<void> {
  const real = await import(path);
  mock.module(path, () => ({ ...real, ...exports }));
}
await replace('./phase-critic', { awaitCriticSettled: async () => {} });
await replace('./workflow-orchestrator-preflight', {
  runPreflight: async () => {
    await run('preflight');
    return {
      done: false,
      task: { themeId: null },
      workflowMode: 'standard',
      currentStatus: 'plan_approved',
      transition,
    };
  },
});
await replace('./workflow-orchestrator-calendar-guard', {
  guardCalendarPhaseBoundary: async () => ({ done: false }),
});
await replace('./workflow-orchestrator-plan-guard', {
  guardPlanValidity: async () => (await run('plan-guard'), { done: false }),
});
await replace('./workflow-orchestrator-protected-path-guard', {
  guardProtectedPathMode: async () => ({ done: false }),
});
await replace('./auto-run/parallel/recheck/recheck-gate', {
  guardParallelRecheck: async () => ({ done: false }),
});
await replace('./workflow-orchestrator-overlap-guard', {
  guardImplementOverlap: async () => (await run('overlap-guard'), { done: false }),
});
await replace('./workflow-orchestrator-agent-prep', {
  prepareAgentAndPrompt: async () => ({
    done: false,
    roleConfig: {},
    agentConfig: {},
    systemPromptContent: '',
  }),
});
await replace('./workflow-orchestrator-preflight-probe', {
  runPreflightProbe: async () => ({ done: false }),
});
await replace('./workflow-orchestrator-context', {
  buildExecutionContext: async () => (await run('context'), 'context'),
  resolveEffectiveModel: async () => 'model',
  reconcileTaskStatusBeforeRun: async () => {},
});
await replace('./budget-dispatch-guard', {
  guardBudgetBeforeDispatch: async () => ({ proceed: true }),
});
await replace('./workflow-orchestrator-execute', { executeAgentWithFallback: agentSpawn });

export const { WorkflowRunner } = await import('./workflow-runner');
export const { mapToQueueItem } = await import('./queue-item-mapper');
export const { settleItemError } = await import('./workflow-runner-item-errors');
export const { WorkflowStageTimeoutError } = await import('./workflow-stage-limit');
export const { isTaskExecutionLocked, getTaskExecutionLockOwner } =
  await import('../agents/task-execution-lock');
export const ledger = await import('../scheduling/auto-restart-merged-code/execution-ledger');
export const { writeRestartWaitState } =
  await import('../scheduling/auto-restart-merged-code/restart-wait-store');
export const { resetRestartWaitCache } =
  await import('../scheduling/auto-restart-merged-code/restart-wait');
export const { readRestartSnapshot, createRestartSnapshotReader } =
  await import('../scheduling/auto-restart-merged-code/restart-snapshot');
export const { decideBoundaryRestart, restartQueueDepth } =
  await import('../scheduling/auto-restart-merged-code/boundary-policy');

afterAll(async () => {
  globalThis.setTimeout = realTimers.set;
  globalThis.clearTimeout = realTimers.clear;
  if (originalEnv.dataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalEnv.dataDir;
  if (originalEnv.limit === undefined) delete process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS;
  else process.env.RAPITAS_WORKFLOW_STAGE_LIMIT_MS = originalEnv.limit;
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

export let taskId = 0;
export let itemId = 0;

beforeEach(async () => {
  armedLimits.clear();
  stageBody.clear();
  agentRun = async () => {};
  agentSpawn.mockClear();
  directQueueWrite.mockClear();
  ledger.resetExecutionLedger();
  writeRestartWaitState({});
  resetRestartWaitCache();
  (WorkflowRunner as unknown as { instance: unknown }).instance = undefined;
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  // A fresh id per test: an abandoned run of an earlier test must not hold this task's lock.
  taskId = 1000 + Math.floor(performance.now());
  await db.task.create({
    data: { id: taskId, title: 'A', status: 'in-progress', workflowStatus: 'plan_approved' },
  });
  itemId = (
    await db.workflowQueueItem.create({
      data: { taskId, status: 'running', currentPhase: 'plan_approved', startedAt: new Date() },
    })
  ).id;
});

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const gate = () => {
  let open = () => {};
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
};
export const itemRow = () => db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } });

export function startRunner(item: unknown) {
  const runner = WorkflowRunner.getInstance();
  const done = (
    runner as unknown as { executeWorkflowItem(i: unknown): Promise<void> }
  ).executeWorkflowItem(item);
  return { runner, done };
}
export const start = async () => startRunner(mapToQueueItem(await itemRow()));

export async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!predicate() && Date.now() < deadline) await sleep(10);
  expect(predicate()).toBe(true);
}

/** Start the runner and return once the given stage is running and holding `release`. */
export async function startInside(stage: string) {
  const entered = gate();
  const body = gate();
  stageBody.set(stage, () => (entered.open(), body.wait));
  const running = await start();
  await entered.wait;
  return { ...running, release: body.open };
}

/** Everything that makes the task look "running". */
export const claims = () => ({
  runner: WorkflowRunner.getInstance().getActiveTaskIds(),
  ledger: ledger.getLedgerTaskIds(),
  lock: isTaskExecutionLocked(taskId),
});
export const held = () => ({ runner: [taskId], ledger: [taskId], lock: true });
export const free = { runner: [], ledger: [], lock: false };
