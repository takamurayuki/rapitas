/**
 * verify-post-save-wait.test
 *
 * Task 1803: the phase timeout must not count the waiting done after verify.md was
 * saved. A table of (save time, end time) runs through the real race on an injected
 * clock, then the publication guard and the selection exclusions. Where the save is
 * announced from is covered by verify-post-save-wait.save-boundary.test.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));
const emptyTasks = { task: { findMany: async () => [], findUnique: async () => null } };
mock.module('../../config/database', () => ({
  prisma: {
    ...emptyTasks,
    agentExecution: { findFirst: async () => null },
    workflowTransition: { findFirst: async () => null },
  },
  ensureDatabaseConnection: async () => {},
}));
mock.module('./late-fail-verify/state', () => ({ hasUnresolvedLateFailVerify: async () => false }));
const timeline = await import('../memory/timeline');
mock.module('../memory/timeline', () => ({ ...timeline, appendEvent: async () => {} }));
// head-selection-outcome only needs its skip list here. Its idle-path collaborators are
// replaced because loading their graph makes bun hold ~50 more directory descriptors in
// the single CI test process, pushing the later keyring tests past the 1024 limit.
const unused = async () => {};
mock.module('./auto-run/backlog-task-promoter', () => ({ promoteBacklogForTheme: unused }));
mock.module('./auto-run/dev-restart-on-dry', () => ({ maybeRestartForUpdate: unused }));
mock.module('../observability', () => ({ logCycleEvent: () => {} }));
mock.module('./auto-run/auto-run-idle-timer', () => ({
  getIdleStopMinutes: unused,
  getSelfRefillWindowStart: unused,
  isWithinSelfRefillWindow: unused,
  shouldRefillBacklogNow: unused,
  markSelfRefillSucceeded: unused,
}));
mock.module('./auto-run/auto-run-notifications', () => ({
  notifyAllDone: unused,
  notifyAllBlocked: unused,
  notifyHeldTasks: unused,
}));
mock.module('./auto-run/auto-run-held-tasks', () => ({
  countHeldTasks: unused,
  formatHeldTasks: unused,
}));
mock.module('./blocked-task-escalation', () => ({ countEscalatedBlocked: unused }));
mock.module('./auto-run/auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: () => {} }));
mock.module('./auto-run/parallel/decision-wait', () => ({ hasDecisionParkedWork: unused }));
const wait = await import('./verify-post-save-wait');
const { notifyAgentStarting } = await import('./phase-clock-signal');
const { raceWorkflowAdvance } = await import('./workflow-runner-item-helpers');
const { publicationAborted } = await import('./publication-cancellation-guard');
const { trackPublication, resetPublicationActivity } =
  await import('./publish/publication-activity');
const { getAbandonedAt, registerExecution, resetExecutionLedger } =
  await import('../scheduling/auto-restart-merged-code/execution-ledger');
const { isCountedAsCompleted } = await import('./awaiting-ci');
const { eligibleTopLevelTodoWhere } = await import('./auto-run/auto-run-eligibility');
const { collectHeadSkipIds } = await import('./auto-run/tick/head-selection-outcome');
const { loadCompanionSkipTaskIds } = await import('./auto-run/tick-reads/companion-skip-ids');

const TASK = 1803;
const MIN = 60_000;
const PHASE_LIMIT = 30 * MIN;
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Manual clock: timers fire in time order while the test advances it. */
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
    for (;;) {
      const next = [...pending].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next || next[1].at > target) break;
      pending.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await flush();
    }
    now = target;
    await flush();
  }
  return { timers, advanceTo };
}

/** What the real dispatch does first: the phase limit counts from here (task 1860). */
function startAgent<T>(execution: Promise<T>): Promise<T> {
  notifyAgentStarting(TASK);
  return execution;
}

type Outcome = 'pending' | 'result' | 'released' | 'timeout' | 'run_error';

/** Start the real race; `saves` and `end` are minutes on the fake clock. */
function startRace(opts: { phase: string; saves: number[]; end?: number; reject?: boolean }) {
  const clock = fakeClock();
  let finish!: () => void;
  let fail!: (err: Error) => void;
  const execution = new Promise<never>((resolve, reject) => {
    finish = () => resolve({ success: true, role: 'verifier', status: 'completed' } as never);
    fail = reject;
  });
  if (opts.end !== undefined) {
    clock.timers.setTimeout(
      () => (opts.reject ? fail(new Error('push failed')) : finish()),
      opts.end * MIN,
    );
  }
  const seen: { outcome: Outcome } = { outcome: 'pending' };
  registerExecution(TASK);
  void raceWorkflowAdvance({ advanceWorkflow: () => startAgent(execution) }, TASK, PHASE_LIMIT, {
    phase: opts.phase,
    timers: clock.timers,
  }).then(
    (result) => (seen.outcome = wait.isPostSaveRelease(result) ? 'released' : 'result'),
    (err: Error) =>
      (seen.outcome = err.message.includes('Phase execution timeout') ? 'timeout' : 'run_error'),
  );
  // Scheduled after the race armed its own timer, so on a tie the limit fires first.
  for (const at of opts.saves) {
    clock.timers.setTimeout(() => wait.notifyVerifySaved(TASK), at * MIN);
  }
  return { clock, seen, finish, fail };
}

beforeEach(() => {
  wait.resetPostSaveWait();
  resetPublicationActivity();
  resetExecutionLedger();
});

describe('phase limit by save time and elapsed time', () => {
  const table: Array<{
    name: string;
    phase?: string;
    saves: number[];
    end?: number;
    reject?: boolean;
    at: number;
    expected: Outcome;
  }> = [
    { name: '1 no save', saves: [], at: 30, expected: 'timeout' },
    { name: '2 no save, ends in time', saves: [], end: 29, at: 29, expected: 'result' },
    {
      name: '3 saved, ends past the phase limit',
      saves: [25],
      end: 35,
      at: 35,
      expected: 'result',
    },
    { name: '4 saved at 25, still waiting at 39', saves: [25], at: 39, expected: 'pending' },
    { name: '4 saved at 25, released at 40', saves: [25], at: 40, expected: 'released' },
    { name: '5 saved at 5, released at 20', saves: [5], at: 20, expected: 'released' },
    { name: '6 saved after the limit', saves: [31], at: 31, expected: 'timeout' },
    { name: '7 a second save does not extend', saves: [10, 20], at: 25, expected: 'released' },
    { name: '8 another phase', phase: 'plan_approved', saves: [10], at: 30, expected: 'timeout' },
    {
      name: '9 saved, then the run rejects',
      saves: [25],
      end: 35,
      reject: true,
      at: 35,
      expected: 'run_error',
    },
  ];

  for (const row of table) {
    test(row.name, async () => {
      const { clock, seen } = startRace({ ...row, phase: row.phase ?? 'in_progress' });
      await clock.advanceTo(row.at * MIN);
      expect(seen.outcome).toBe(row.expected);
      // Only a timeout abandons the run's publications.
      expect(getAbandonedAt(TASK) !== null).toBe(row.expected === 'timeout');
    });
  }

  test('a save just before the limit and just on it', async () => {
    const early = startRace({ phase: 'in_progress', saves: [29.999] });
    await early.clock.advanceTo(PHASE_LIMIT);
    expect(early.seen.outcome).toBe('pending');
    wait.resetPostSaveWait();
    // The phase timer was armed first, so a save at the very limit is too late.
    const onTheLimit = startRace({ phase: 'in_progress', saves: [30] });
    await onTheLimit.clock.advanceTo(PHASE_LIMIT);
    expect(onTheLimit.seen.outcome).toBe('timeout');
  });

  test("an earlier run's save is not counted for the next run", async () => {
    const first = startRace({ phase: 'in_progress', saves: [1], end: 2 });
    await first.clock.advanceTo(2 * MIN);
    const second = startRace({ phase: 'in_progress', saves: [] });
    await second.clock.advanceTo(PHASE_LIMIT);
    expect(second.seen.outcome).toBe('timeout');
  });
});

describe('publication after the save', () => {
  test('goes through every step, past both limits, without abandonment', async () => {
    const clock = fakeClock();
    const steps: Array<() => void> = [];
    const step = () => new Promise<void>((resolve) => steps.push(resolve));
    const seen: boolean[] = [];
    let reachedEnd = false;
    registerExecution(TASK);
    const racing = raceWorkflowAdvance(
      {
        advanceWorkflow: () =>
          trackPublication(TASK, async () => {
            wait.notifyVerifySaved(TASK);
            for (const boundary of ['entry', 'after_verification_gate', 'before_pr'] as const) {
              await step();
              seen.push(await publicationAborted(TASK, boundary));
            }
            reachedEnd = true;
            return { success: true, role: 'verifier', status: 'completed' } as never;
          }),
      },
      TASK,
      PHASE_LIMIT,
      { phase: 'in_progress', timers: clock.timers },
    );
    await clock.advanceTo(60 * MIN);
    const released = await racing;
    expect(wait.isPostSaveRelease(released)).toBe(true);
    expect(wait.detachedPostSaveTaskIds()).toEqual([TASK]);
    for (let i = 0; i < 3; i++) {
      steps[i]();
      await flush();
    }
    expect(seen).toEqual([false, false, false]);
    expect(reachedEnd).toBe(true);
    expect(getAbandonedAt(TASK)).toBeNull();
    expect(wait.detachedPostSaveTaskIds()).toEqual([]);
  });

  test('a rejection after the release is swallowed and frees the task', async () => {
    const { clock, seen, fail } = startRace({ phase: 'in_progress', saves: [1] });
    await clock.advanceTo(16 * MIN);
    expect(seen.outcome).toBe('released');
    fail(new Error('push failed'));
    await flush();
    expect(wait.detachedPostSaveTaskIds()).toEqual([]);
  });
});

describe('selection while a released run is still publishing', () => {
  const prisma = emptyTasks as never;

  test('is excluded from head, companion and waiting counts until the run ends', async () => {
    const before = eligibleTopLevelTodoWhere(1);
    const { clock, finish } = startRace({ phase: 'in_progress', saves: [1] });
    await clock.advanceTo(16 * MIN);
    expect(await collectHeadSkipIds(prisma, 1)).toEqual([TASK]);
    expect(await loadCompanionSkipTaskIds(prisma, 1)).toEqual([TASK]);
    expect(eligibleTopLevelTodoWhere(1).AND).toContainEqual({ id: { notIn: [TASK] } });
    // A caller's own id filter must not replace the exclusion.
    expect(eligibleTopLevelTodoWhere(1, { id: TASK }).AND).toContainEqual({
      id: { notIn: [TASK] },
    });
    finish();
    await flush();
    expect(await collectHeadSkipIds(prisma, 1)).toEqual([]);
    expect(await loadCompanionSkipTaskIds(prisma, 1)).toEqual([]);
    expect(eligibleTopLevelTodoWhere(1)).toEqual(before);
  });

  test('a handed-off item is never counted as completed work', () => {
    expect(isCountedAsCompleted({ status: 'completed', currentPhase: 'post_save_wait' })).toBe(
      false,
    );
    expect(isCountedAsCompleted({ status: 'completed', currentPhase: 'completed' })).toBe(true);
  });

  test('releases the slot only for an unfinished task', () => {
    const item = { currentPhase: 'post_save_wait' };
    const release = (status: string, workflowStatus: string | null = 'in_progress') =>
      wait.isPostSaveWaitSlotRelease(item, { status, workflowStatus });
    expect(release('in-progress')).toBe(true);
    expect(release('todo')).toBe(true);
    for (const status of ['done', 'blocked', 'failed', 'completed']) {
      expect(release(status)).toBe(false);
    }
    expect(release('in-progress', 'completed')).toBe(false);
    expect(wait.isPostSaveWaitSlotRelease(item, null)).toBe(false);
    expect(wait.isPostSaveWaitSlotRelease(null, { status: 'in-progress' })).toBe(false);
    expect(
      wait.isPostSaveWaitSlotRelease({ currentPhase: 'completed' }, { status: 'in-progress' }),
    ).toBe(false);
  });
});
