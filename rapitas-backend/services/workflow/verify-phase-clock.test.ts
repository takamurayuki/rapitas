/**
 * verify-phase-clock.test
 *
 * Task 1860: the verify phase limit is counted from the verifier's start, and the
 * preparation before it has its own limit. The real race, the real execution lock
 * and the real executeAgentWithFallback run on a hand-advanced clock; only the CLI
 * run itself is replaced.
 * NOTE: imports only modules that exist on the base commit, so on the base commit
 * these tests fail on behaviour (phase timeout), not on import.
 */
import { afterAll, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));
const prisma = {
  task: { findMany: async () => [], findUnique: async () => null },
  workflowTransition: { findFirst: async () => null, findMany: async () => [] },
  agentExecution: { findFirst: async () => null },
};
mock.module('../../config/database', () => ({ prisma, ensureDatabaseConnection: async () => {} }));
const logger = await import('../../config/logger');
mock.module('../../config', () => ({ ...logger, prisma }));

/** Minutes each CLI run takes, in call order; `null` never ends. */
let cliRuns: Array<{ ms: number | null; success: boolean }> = [];
let cliCalls = 0;
let wait: (ms: number) => Promise<void> = async () => {};
mock.module('./workflow-agent-executor', () => ({
  executeCLIAgent: async () => {
    const next = cliRuns[cliCalls++] ?? { ms: null, success: true };
    if (next.ms === null) await new Promise<never>(() => {});
    else await wait(next.ms);
    return { success: next.success, role: 'verifier', status: 'completed' };
  },
  executeAPIAgent: async () => ({ success: true, role: 'verifier', status: 'completed' }),
}));
mock.module('./workflow-orchestrator-agent-config', () => ({
  resolveExecutableAgentConfig: async (config: unknown) => config,
}));
const fallbacks = mock(
  async (params: { runAgent: (cfg: unknown) => Promise<unknown>; currentConfig: object }) =>
    params.runAgent({ ...params.currentConfig }),
);
mock.module('./workflow-provider-fallback', () => ({
  hasProviderErrorInOutput: async () => false,
  tryProviderFallback: fallbacks,
}));

const { raceWorkflowAdvance } = await import('./workflow-runner-item-helpers');
const { executeAgentWithFallback } = await import('./workflow-orchestrator-execute');
const lock = await import('../agents/task-execution-lock');
const saveWait = await import('./verify-post-save-wait');

const MIN = 60_000;
const PHASE_LIMIT = 30 * MIN;
const EPOCH = Date.parse('2026-12-07T22:46:45.000Z');
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** Manual clock that also moves Date.now, so the lock expiry follows it. */
function fakeClock() {
  let now = 0;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers = {
    setTimeout: (fn: () => void, ms: number) => {
      pending.set(++seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (id: unknown) => void pending.delete(id as number),
  };
  async function advanceTo(target: number) {
    await flush();
    for (;;) {
      const next = [...pending].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next || next[1].at > target) break;
      pending.delete(next[0]);
      now = next[1].at;
      setSystemTime(new Date(EPOCH + now));
      next[1].fn();
      await flush();
    }
    now = target;
    setSystemTime(new Date(EPOCH + now));
    await flush();
  }
  const sleep = (ms: number) => new Promise<void>((resolve) => void timers.setTimeout(resolve, ms));
  return { timers, advanceTo, sleep };
}

let nextTask = 186000;

interface Scenario {
  preparationMs: number | null;
  runs?: Array<{ ms: number | null; success: boolean }>;
  phase?: string;
  /** Acquire the lock only after the preparation, as a hung admission would. */
  lockAfterPreparation?: boolean;
}

/** The orchestrator's shape: lock, preparation, ownership check, real agent dispatch. */
function startRace(scenario: Scenario) {
  const taskId = ++nextTask;
  const clock = fakeClock();
  setSystemTime(new Date(EPOCH));
  cliRuns = scenario.runs ?? [];
  cliCalls = 0;
  wait = clock.sleep;
  const seen: { outcome: string; error?: Error & { stage?: string } } = { outcome: 'pending' };
  let runError: unknown;

  const advanceWorkflow = async () => {
    const prepare = () =>
      scenario.preparationMs === null
        ? new Promise<never>(() => {})
        : clock.sleep(scenario.preparationMs);
    if (scenario.lockAfterPreparation) await prepare();
    lock.acquireTaskExecutionLock(taskId, lock.WORKFLOW_LOCK_TTL_MS);
    const owner = lock.getTaskExecutionLockOwner(taskId);
    try {
      if (!scenario.lockAfterPreparation) await prepare();
      return await executeAgentWithFallback({
        taskId,
        assertOwnership: () => {
          if (lock.getTaskExecutionLockOwner(taskId) !== owner) throw new Error('revoked');
        },
        task: {} as never,
        transition: { role: 'verifier' } as never,
        systemPromptContent: '',
        context: '',
        language: 'ja',
        agentConfig: { agentType: 'claude-code' } as never,
        effectiveModelId: null,
        currentStatus: 'in_progress',
        advanceFn: async () => ({}) as never,
        devConfigFn: async () => ({ id: 1 }),
      });
    } catch (err) {
      runError = err;
      throw err;
    } finally {
      lock.releaseTaskExecutionLock(taskId, owner);
    }
  };

  void raceWorkflowAdvance({ advanceWorkflow }, taskId, PHASE_LIMIT, {
    phase: scenario.phase ?? 'in_progress',
    timers: clock.timers,
  }).then(
    (result) => (seen.outcome = saveWait.isPostSaveRelease(result) ? 'released' : 'result'),
    (err: Error) => {
      seen.error = err;
      seen.outcome = err.message.includes('Phase execution timeout') ? 'timeout' : err.name;
    },
  );
  return { taskId, clock, seen, runError: () => runError };
}

beforeEach(() => {
  saveWait.resetPostSaveWait();
  fallbacks.mockClear();
});
afterAll(() => void setSystemTime());

describe('the verify phase limit is counted from the verifier start', () => {
  test('13 min preparation then 20 min verifier completes', async () => {
    const run = startRace({ preparationMs: 13 * MIN, runs: [{ ms: 20 * MIN, success: true }] });
    await run.clock.advanceTo(33 * MIN);
    expect(run.seen.outcome).toBe('result');
  });

  test('1781 shape does not time out', async () => {
    const run = startRace({ preparationMs: 809_000, runs: [{ ms: 999_000, success: true }] });
    await run.clock.advanceTo(1_808_000);
    expect(run.seen.outcome).toBe('result');
  });

  test('verifier over 30 min times out', async () => {
    const run = startRace({ preparationMs: 13 * MIN, runs: [{ ms: 31 * MIN, success: true }] });
    await run.clock.advanceTo(43 * MIN - 1);
    expect(run.seen.outcome).toBe('pending');
    await run.clock.advanceTo(43 * MIN);
    expect(run.seen.outcome).toBe('timeout');
    expect(run.seen.error?.message).toContain('(30 minutes)');
  });

  test('second start does not extend the limit', async () => {
    const run = startRace({
      preparationMs: 5 * MIN,
      runs: [
        { ms: 10 * MIN, success: false },
        { ms: 25 * MIN, success: true },
      ],
    });
    await run.clock.advanceTo(35 * MIN);
    expect(cliCalls).toBe(2);
    expect(run.seen.outcome).toBe('timeout');
  });

  test('another phase keeps the limit counted from the phase start', async () => {
    const run = startRace({
      preparationMs: 13 * MIN,
      runs: [{ ms: 20 * MIN, success: true }],
      phase: 'plan_approved',
    });
    await run.clock.advanceTo(30 * MIN);
    expect(run.seen.outcome).toBe('timeout');
  });
});

describe('the preparation has its own limit', () => {
  test('endless preparation is cut with its reason', async () => {
    const run = startRace({ preparationMs: null });
    await run.clock.advanceTo(25 * MIN - 1);
    expect(run.seen.outcome).toBe('pending');
    await run.clock.advanceTo(25 * MIN);
    expect(run.seen.outcome).toBe('WorkflowStageTimeoutError');
    expect(run.seen.error?.stage).toBe('preparation');
    expect(run.seen.error?.message).toContain(String(25 * MIN));
    expect(lock.isTaskExecutionLocked(run.taskId)).toBe(false);
  });

  test('late start is refused', async () => {
    const run = startRace({ preparationMs: 26 * MIN });
    await run.clock.advanceTo(27 * MIN);
    expect(run.seen.outcome).toBe('WorkflowStageTimeoutError');
    expect(cliCalls).toBe(0);
    expect(run.runError()).toBeInstanceOf(Error);
  });

  test('late start is refused without a lock', async () => {
    const run = startRace({ preparationMs: 26 * MIN, lockAfterPreparation: true });
    await run.clock.advanceTo(27 * MIN);
    expect(cliCalls).toBe(0);
    expect(fallbacks).toHaveBeenCalledTimes(0);
    expect((run.runError() as Error).name).toBe('ExecutionCancelledError');
    expect(lock.isTaskExecutionLocked(run.taskId)).toBe(false);
  });

  test('start on the limit is refused', async () => {
    const run = startRace({ preparationMs: 25 * MIN });
    await run.clock.advanceTo(25 * MIN);
    expect(run.seen.outcome).toBe('WorkflowStageTimeoutError');
    expect(cliCalls).toBe(0);
  });

  test('a save during the preparation leaves only the post-save limit', async () => {
    const run = startRace({ preparationMs: 10 * MIN });
    await run.clock.advanceTo(5 * MIN);
    saveWait.notifyVerifySaved(run.taskId);
    await run.clock.advanceTo(20 * MIN - 1);
    expect(run.seen.outcome).toBe('pending');
    await run.clock.advanceTo(20 * MIN);
    expect(run.seen.outcome).toBe('released');
  });
});

describe('the execution lock outlives the longer phase', () => {
  test('real runAgent starts the verifier clock and extends the lock', async () => {
    const run = startRace({ preparationMs: 24 * MIN });
    await run.clock.advanceTo(53 * MIN);
    expect(run.seen.outcome).toBe('pending');
    saveWait.notifyVerifySaved(run.taskId);
    await run.clock.advanceTo(68 * MIN);
    expect(run.seen.outcome).toBe('released');
    // Past the 63 minute TTL counted from the acquisition.
    expect(lock.isTaskExecutionLocked(run.taskId)).toBe(true);
  });

  test('extend rejects a foreign or expired owner', () => {
    setSystemTime(new Date(EPOCH));
    const taskId = ++nextTask;
    lock.acquireTaskExecutionLock(taskId, MIN);
    const owner = lock.getTaskExecutionLockOwner(taskId)!;
    const extend = Reflect.get(lock, 'extendTaskExecutionLock') as (
      id: number,
      who: symbol,
      ttlMs: number,
    ) => boolean;
    expect(extend(taskId, Symbol(), 10 * MIN)).toBe(false);
    expect(extend(taskId, owner, 10 * MIN)).toBe(true);
    setSystemTime(new Date(EPOCH + 10 * MIN));
    expect(extend(taskId, owner, 10 * MIN)).toBe(false);
  });
});
