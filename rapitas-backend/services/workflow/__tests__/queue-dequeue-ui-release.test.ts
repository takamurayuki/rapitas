/**
 * queue-dequeue-ui-release.test
 *
 * While a restart is deferred only because the UI is in use, new work may start
 * (task 1685). Statically imports nothing that did not exist before the fix, so
 * the file fails on assertions (not on load) against the old code.
 */
import { describe, test, expect, mock, beforeEach, afterAll, setSystemTime } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const originalDataDir = process.env.RAPITAS_DATA_DIR;
const originalHoldMax = process.env.RAPITAS_RESTART_UI_HOLD_MAX_MS;
const originalUiQuiet = process.env.RAPITAS_RESTART_UI_QUIET_MS;
const dataDir = mkdtempSync(join(tmpdir(), 'dequeue-ui-release-'));
process.env.RAPITAS_DATA_DIR = dataDir;

const noopLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
};

const itemRow = {
  id: 1,
  taskId: 10,
  orchestraSessionId: null,
  priority: 50,
  status: 'queued',
  currentPhase: 'draft',
  dependencies: '[]',
  retryCount: 0,
  maxRetries: 3,
  errorMessage: null,
  result: null,
  queuedAt: new Date(0),
  startedAt: null,
  completedAt: null,
};

const prismaMock = {
  workflowQueueItem: {
    findMany: mock(async () => [] as unknown[]),
    findFirst: mock(async () => null),
    count: mock(async () => 0),
    update: mock(async () => ({ ...itemRow, status: 'running' })),
    findUnique: mock(async () => itemRow),
  },
  task: { findMany: mock(async () => []), findUnique: mock(async () => null) },
  themeAutoRun: { findMany: mock(async () => []), findFirst: mock(async () => null) },
  $transaction: mock(async (cb: (tx: unknown) => unknown): Promise<unknown> => cb(prismaMock)),
};

mock.module('../queue-theme-guard', () => ({ isQueueThemeRunning: async () => true }));
mock.module('../workflow-orchestrator-overlap-guard', () => ({ isOverlapHeld: () => false }));
mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../../config/database', () => ({ prisma: prismaMock }));
mock.module('../../../config', () => ({
  prisma: prismaMock,
  createLogger: () => noopLogger,
  logger: noopLogger,
  ensureDatabaseConnection: () => Promise.resolve(),
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => 'default',
  getProjectRoot: () => '/tmp/rapitas-test',
}));
mock.module('../queue-dequeue-candidate-decision', () => ({
  readClaimDecision: async () => ({ blocked: false, reason: null, fingerprint: '' }),
  claimStillAllowed: async () => true,
}));
mock.module('../../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => null,
  taskRowConfirmedAbsent: async () => false,
}));

const SCHEDULING = '../../scheduling/auto-restart-merged-code';
const { tryDequeueCandidate } = await import('../queue-dequeue-candidate');
const { parkItemIfHalted } = await import('../workflow-runner-halt-guard');
const { reserveNormalSelection } = await import('../auto-run/ci-wait/ci-repair-admission');
const { guardedStart } = await import(`${SCHEDULING}/guarded-start`);
const { countDispatchableQueued } = await import(`${SCHEDULING}/dispatchable-queue-depth`);
const holdState = await import(`${SCHEDULING}/boundary/restart-hold-state`);
const { noteRestartHold } = holdState;
const timing = await import(`${SCHEDULING}/boundary/restart-timing-config`);
const { withRestartGate } = await import(`${SCHEDULING}/restart-gate`);
const { resetRestartWaitCache } = await import(`${SCHEDULING}/restart-wait`);
const { writeRestartWaitState } = await import(`${SCHEDULING}/restart-wait-store`);
const { recordUiRequest, resetUiActivity } = await import(`${SCHEDULING}/ui-activity-tracker`);

const MINUTE = 60 * 1000;
const BASE = Date.UTC(2026, 11, 1, 2, 0, 0);
let caseNumber = 0;
let t0 = BASE;

function startWait(waitStartedAt: number): void {
  writeRestartWaitState({ phase: 'waiting', waitStartedAt });
  resetRestartWaitCache();
}

/** A wait whose boundary evaluation deferred for UI use, with a request one minute ago. */
function deferForUi(): void {
  startWait(t0 - 10 * MINUTE);
  noteRestartHold('ui-active-deferred', t0);
  recordUiRequest(t0 - MINUTE);
}

const dequeue = () => tryDequeueCandidate(itemRow, 5);

beforeEach(() => {
  caseNumber += 1;
  // A distinct wait per case: held state is keyed by the wait it belongs to.
  t0 = BASE + caseNumber * 24 * 60 * MINUTE;
  setSystemTime(new Date(t0));
  writeRestartWaitState({});
  resetRestartWaitCache();
  resetUiActivity();
  delete process.env.RAPITAS_RESTART_UI_HOLD_MAX_MS;
  delete process.env.RAPITAS_RESTART_UI_QUIET_MS;
  prismaMock.$transaction.mockClear();
  prismaMock.workflowQueueItem.findMany.mockClear();
});

afterAll(() => {
  setSystemTime();
  writeRestartWaitState({});
  resetRestartWaitCache();
  resetUiActivity();
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  if (originalHoldMax !== undefined) process.env.RAPITAS_RESTART_UI_HOLD_MAX_MS = originalHoldMax;
  if (originalUiQuiet !== undefined) process.env.RAPITAS_RESTART_UI_QUIET_MS = originalUiQuiet;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('dispatch while a restart is deferred for UI use', () => {
  test('Q1: the queue starts a new execution', async () => {
    deferForUi();
    expect(await dequeue()).not.toBeNull();
    expect(prismaMock.$transaction).toHaveBeenCalled();
  });

  test('Q2: a wait held only by running work keeps draining', async () => {
    startWait(t0 - 10 * MINUTE);
    noteRestartHold('active-executions', t0);
    recordUiRequest(t0);
    expect(await dequeue()).toBeNull();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  test('Q2: a later drain reason does not take back the release', async () => {
    deferForUi();
    noteRestartHold('active-executions', t0);
    expect(await dequeue()).not.toBeNull();
  });

  test('Q3: draining resumes once the UI has been quiet for 3 minutes', async () => {
    deferForUi();
    setSystemTime(new Date(t0 + 2 * MINUTE - 1));
    expect(await dequeue()).not.toBeNull();
    prismaMock.$transaction.mockClear();
    setSystemTime(new Date(t0 + 2 * MINUTE));
    expect(await dequeue()).toBeNull();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    // A new operation inside the ceiling releases again.
    recordUiRequest(Date.now());
    expect(await dequeue()).not.toBeNull();
  });

  test('Q4: the release ends 30 minutes after the first UI deferral', async () => {
    deferForUi();
    setSystemTime(new Date(t0 + 20 * MINUTE));
    // A later deferral must not move the origin.
    noteRestartHold('ui-active-deferred', Date.now());
    setSystemTime(new Date(t0 + 30 * MINUTE - 1));
    recordUiRequest(Date.now());
    expect(await dequeue()).not.toBeNull();
    setSystemTime(new Date(t0 + 30 * MINUTE));
    recordUiRequest(Date.now());
    expect(await dequeue()).toBeNull();
  });

  test('Q4: a replaced wait does not inherit the release', async () => {
    deferForUi();
    startWait(t0);
    expect(await dequeue()).toBeNull();
  });

  test('Q5: the shared admission and the next-phase guard both let work through', async () => {
    deferForUi();
    expect(
      await guardedStart(
        async () => 'start',
        async () => 'waiting',
      ),
    ).toBe('start');
    const updateStatus = mock(async () => {});
    const parked = await parkItemIfHalted(
      { updateStatus },
      { id: 1, taskId: 10 },
      'plan_approved',
      () => {},
    );
    expect(parked).toBe(false);
    expect(updateStatus).not.toHaveBeenCalled();
  });

  test('Q6: the restart gate counts the real queue while released, 0 afterwards', async () => {
    deferForUi();
    const db = {
      themeAutoRun: { findMany: async () => [] },
      workflowQueueItem: { count: async () => 2, findMany: async () => [] },
    };
    expect(await countDispatchableQueued(db)).toBe(2);
    setSystemTime(new Date(t0 + 5 * MINUTE));
    expect(await countDispatchableQueued(db)).toBe(0);
  });

  test('Q7: the normal selection reserves only while dispatch is open', async () => {
    const db = prismaMock as unknown as Parameters<typeof reserveNormalSelection>[0];
    startWait(t0 - 10 * MINUTE);
    await reserveNormalSelection(db, 1, 10, false);
    expect(prismaMock.workflowQueueItem.findMany).not.toHaveBeenCalled();

    noteRestartHold('ui-active-deferred', t0);
    recordUiRequest(t0);
    await reserveNormalSelection(db, 1, 10, false);
    expect(prismaMock.workflowQueueItem.findMany).toHaveBeenCalled();
  });

  test.each([undefined, '', '0', '-1', 'abc'])('Q4: ceiling %p is 30 minutes', (raw) => {
    if (raw !== undefined) process.env.RAPITAS_RESTART_UI_HOLD_MAX_MS = raw;
    expect(timing.resolveRestartUiHoldMaxMs()).toBe(30 * MINUTE);
  });

  test('each seal lifts only itself, and lifting twice is harmless', async () => {
    deferForUi();
    const first = await holdState.sealUiRelease(Date.now());
    const second = await holdState.sealUiRelease(Date.now());
    first();
    first();
    expect(await dequeue()).toBeNull();
    second();
    expect(await dequeue()).not.toBeNull();
  });

  test('sealing waits for the start registration already in the gate', async () => {
    deferForUi();
    const order: string[] = [];
    const inFlight = withRestartGate(async () => {
      await Promise.resolve();
      order.push('registered');
    });
    const release = await holdState.sealUiRelease(Date.now());
    order.push('sealed');
    await inFlight;
    release();
    expect(order).toEqual(['registered', 'sealed']);
  });

  test('outside a restart wait nothing is held and a seal is a no-op', async () => {
    noteRestartHold('ui-active-deferred', t0);
    const release = await holdState.sealUiRelease(Date.now());
    expect(holdState.isDispatchHeldByRestartWait()).toBe(false);
    expect(holdState.isUiHoldOpen(Date.now())).toBe(false);
    release();
  });

  test.each([
    '../../scheduling/auto-restart-merged-code/guarded-start.ts',
    '../../scheduling/auto-restart-merged-code/dispatchable-queue-depth.ts',
    '../queue-dequeue-candidate.ts',
    '../workflow-runner-halt-guard.ts',
    '../auto-run/auto-run-advance-select.ts',
    '../auto-run/ci-wait/ci-repair-admission.ts',
  ])('Q8: %s asks the UI-aware predicate, not the raw wait', (file) => {
    const source = readFileSync(resolve(import.meta.dir, file), 'utf8');
    expect(source).not.toContain('isRestartWaitActive(');
    expect(source).toContain('isDispatchHeldByRestartWait(');
  });
});
