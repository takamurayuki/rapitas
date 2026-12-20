/**
 * restart-snapshot.abandoned.test
 *
 * Case table for task 1789: a run cut off by the phase timeout stops counting for
 * the restart checks at once when nothing of it is still running, and keeps
 * counting while something is (or cannot be read). Uses the real race, ledger
 * and reader; only the database, the child list and the clock are injected.
 */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import type { ActiveExecutionEntry } from '../../../agents/resumable-execution/current-active-task-ids';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));
mock.module('../../../../config', () => ({ prisma: {} }));
mock.module('../../../../config/database', () => ({ prisma: {} }));
mock.module('../../../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => null,
  resolveTaskForPlanApproval: async () => null,
}));
mock.module('../../../memory/timeline', () => ({ appendEvent: async () => {} }));

const { raceWorkflowAdvance } = await import('../../../workflow/workflow-runner-item-helpers');
const { admitAdvance, withAdmittedAdvance } = await import('../guarded-start');
const { LEDGER_ENTRY_MAX_AGE_MS, getLedgerRegistrations, registerExecution, resetExecutionLedger } =
  await import('../execution-ledger');
const { registerVerifyCompletion, resetVerifyCompletionRegistry } =
  await import('../../../workflow/verify-completion-inflight');
const { SUBSTANCELESS_GRACE_MS, createRestartSnapshotReader } = await import('../restart-snapshot');

const TASK = 1785;
const EXECUTION = 10364;
const never = <T>() => new Promise<T>(() => {});

interface Row {
  id: number;
  status: string;
  taskId: number;
}

function makeWorld() {
  const world = {
    offset: 0,
    /** Executions still held in the orchestrator's memory (a stop that failed). */
    held: [] as number[],
    rows: [] as Row[],
    children: [] as Array<number | null>,
    failing: null as 'db' | 'pid' | null,
    /** Runs once, right after the first per-task query took its result. */
    duringQuery: null as null | (() => void),
  };
  const entries = (): ActiveExecutionEntry[] => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const oldest = new Map<number, number>();
    for (const { taskId, registeredAt } of getLedgerRegistrations()) {
      oldest.set(taskId, Math.min(registeredAt, oldest.get(taskId) ?? registeredAt));
    }
    return [
      ...world.held.map((id) => ({
        id,
        sources: [{ source: 'orchestrator' as const, registeredAt: iso(0) }],
      })),
      ...[...oldest].map(([taskId, at]) => ({
        id: -taskId,
        sources: [{ source: 'ledger' as const, registeredAt: iso(at) }],
      })),
    ];
  };
  const reader = createRestartSnapshotReader({
    diagnose: async () => ({ collectedAt: new Date().toISOString(), entries: entries() }),
    loadDb: async () => ({
      agentExecution: {
        findMany: async ({ where }) => {
          if (world.failing === 'db') throw new Error('db down');
          const ids = (where.id as { in: number[] } | undefined)?.in;
          const taskIds = (where.session as { config: { taskId: { in: number[] } } } | undefined)
            ?.config.taskId.in;
          const result = world.rows
            .filter((row) => !ids || ids.includes(row.id))
            .filter((row) => !where.status || row.status === where.status)
            .filter((row) => !taskIds || taskIds.includes(row.taskId))
            .map((row) => ({ ...row, session: { config: { taskId: row.taskId } } }));
          if (taskIds) {
            const hook = world.duringQuery;
            world.duringQuery = null;
            hook?.();
          }
          return result;
        },
      },
    }),
    listCliChildTaskIds: () => {
      if (world.failing === 'pid') throw new Error('pid down');
      return world.children;
    },
    now: () => Date.now() + world.offset,
    warn: () => {},
  });
  const count = async () =>
    (
      await reader(async () => ({
        activeExecutions: entries().length,
        activeExecutionsDegraded: false,
      }))
    ).activeExecutions;
  return { world, count };
}

/** The runner's own path: admit, race the advance against a short backstop. */
async function runPhase(advance: () => Promise<unknown>, timeoutMs: number): Promise<unknown> {
  const orchestrator = {
    advanceWorkflow: async () => {
      const admission = (await admitAdvance(TASK))!;
      try {
        await advance();
        return { success: true as const, role: 'verifier' as const, status: 'verify_done' };
      } finally {
        admission.release();
      }
    },
  };
  const started = await withAdmittedAdvance(TASK, async () => ({
    completion: raceWorkflowAdvance(orchestrator as never, TASK, timeoutMs),
  }));
  return started!.completion;
}

const cutOff = async (advance: () => Promise<unknown> = never) => {
  await expect(runPhase(advance, 5)).rejects.toThrow('Phase execution timeout');
};

beforeEach(() => {
  resetExecutionLedger();
  resetVerifyCompletionRegistry();
});

describe('a run cut off by the phase timeout', () => {
  test('stop failed but nothing runs: leaves the restart count before the grace period', async () => {
    const { world, count } = makeWorld();
    await cutOff();
    world.held = [EXECUTION];
    world.rows = [{ id: EXECUTION, status: 'completed', taskId: TASK }];
    expect(await count()).toBe(0);
  });

  type World = ReturnType<typeof makeWorld>['world'];
  test.each<[string, (w: World) => void]>([
    [
      'a running AgentExecution',
      (w) => w.rows.push({ id: EXECUTION, status: 'running', taskId: TASK }),
    ],
    ['a live cli child of the task', (w) => w.children.push(TASK)],
    ['a live cli child of unknown owner', (w) => w.children.push(null)],
    ['post-verify automation in flight', () => registerVerifyCompletion(TASK, never())],
  ])('%s keeps it counted, before and after the grace period', async (_label, arrange) => {
    const { world, count } = makeWorld();
    await cutOff();
    arrange(world);
    expect(await count()).toBe(1);
    world.offset = SUBSTANCELESS_GRACE_MS;
    expect(await count()).toBe(1);
  });

  test('a publication that outlives the advance counts until it ends', async () => {
    const { trackPublication } = await import('../../../workflow/publish/publication-activity');
    const { world, count } = makeWorld();
    let finishAdvance!: () => void;
    let finishPublication!: () => void;
    // Started outside the run, like an HTTP save by the CLI agent.
    const publication = trackPublication(
      TASK,
      () => new Promise<void>((resolve) => (finishPublication = resolve)),
    );
    await cutOff(() => new Promise<void>((resolve) => (finishAdvance = resolve)));
    finishAdvance();
    await Bun.sleep(0);
    expect(await count()).toBe(1);
    world.offset = SUBSTANCELESS_GRACE_MS;
    expect(await count()).toBe(1);
    finishPublication();
    await publication;
    expect(await count()).toBe(0);
  });

  test.each(['db', 'pid'] as const)('an unreadable %s keeps the raw count', async (failing) => {
    const { world, count } = makeWorld();
    await cutOff();
    world.failing = failing;
    expect(await count()).toBe(1);
  });

  test('a retry registered after the cut-off keeps the task counted', async () => {
    const { count } = makeWorld();
    await cutOff();
    await Bun.sleep(2);
    registerExecution(TASK);
    expect(await count()).toBe(1);
  });

  test('a retry registered while the database is being queried is not excluded', async () => {
    const { world, count } = makeWorld();
    await cutOff();
    world.duringQuery = () => void registerExecution(TASK);
    expect(await count()).toBe(1);
  });
});

describe('a run that was not cut off', () => {
  // Task 2074: confirming the screen starts the commit/PR pipeline with no run at all,
  // and a restart 8 minutes later cut it off.
  test('a publication started with no run counts until it ends', async () => {
    const { trackPublication } = await import('../../../workflow/publish/publication-activity');
    const { count } = makeWorld();
    expect(await count()).toBe(0);
    let finish!: () => void;
    const publication = trackPublication(
      TASK,
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    expect(await count()).toBe(1);
    finish();
    await publication;
    expect(await count()).toBe(0);
  });

  test('a run publishing its own task is not counted twice', async () => {
    const { trackPublication } = await import('../../../workflow/publish/publication-activity');
    const { count } = makeWorld();
    registerExecution(TASK);
    let finish!: () => void;
    const publication = trackPublication(
      TASK,
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    expect(await count()).toBe(1);
    finish();
    await publication;
  });

  test('a normally finished run leaves the count', async () => {
    const { count } = makeWorld();
    await runPhase(async () => {}, 1000);
    expect(await count()).toBe(0);
  });

  test('a run still within its limit stays counted', async () => {
    const { count } = makeWorld();
    registerExecution(TASK);
    expect(await count()).toBe(1);
  });
});

describe('which registrations belong to the abandoned run', () => {
  const at = Date.parse('2026-12-05T04:26:24.000Z');
  const entry = (...times: Array<string | null>): ActiveExecutionEntry => ({
    id: -TASK,
    sources: times.map((registeredAt) => ({ source: 'ledger', registeredAt })),
  });

  test.each<[string, ActiveExecutionEntry, number | null, boolean]>([
    ['registered at the same millisecond', entry('2026-12-05T04:26:24.000Z'), at, true],
    ['registered one millisecond later', entry('2026-12-05T04:26:24.001Z'), at, false],
    [
      'one source is later',
      entry('2026-12-05T04:00:00.000Z', '2026-12-05T05:00:00.000Z'),
      at,
      false,
    ],
    ['a source has no time', entry(null), at, false],
    ['no sources', entry(), at, false],
    ['the task was not abandoned', entry('2026-12-05T04:00:00.000Z'), null, false],
  ])('%s', async (_label, value, abandonedAt, expected) => {
    const { isAbandonedEntry } = await import('./abandoned-run');
    expect(isAbandonedEntry(value, abandonedAt)).toBe(expected);
  });
});

// A publication still running must keep its cut-off task counted however old the
// ledger entries get (the ledger's 6 h backstop must not hide running work).
describe('a publication left running by a cut-off run, past the ledger max age', () => {
  afterEach(() => void setSystemTime());

  /** Starts a publication of the kind and returns how to finish it. */
  type Start = () => Promise<() => Promise<void>>;
  const tracked: Start = async () => {
    const { trackPublication } = await import('../../../workflow/publish/publication-activity');
    let finish!: () => void;
    const done = trackPublication(TASK, () => new Promise<void>((resolve) => (finish = resolve)));
    return async () => {
      finish();
      await done;
    };
  };
  const postVerify: Start = async () => {
    let finish!: () => void;
    registerVerifyCompletion(TASK, new Promise<void>((resolve) => (finish = resolve)));
    return async () => {
      finish();
      await Bun.sleep(0);
    };
  };

  test.each<[string, Start, 'before' | 'after', boolean]>([
    ['re-verification running at the cut-off, advance ended', postVerify, 'before', true],
    ['push or PR waiting at the cut-off, advance ended', tracked, 'before', true],
    ['re-verification running at the cut-off, advance never ends', postVerify, 'before', false],
    ['push or PR waiting at the cut-off, advance never ends', tracked, 'before', false],
    ['re-verification started after the cut-off, advance ended', postVerify, 'after', true],
    ['push or PR started after the cut-off, advance ended', tracked, 'after', true],
  ])('%s', async (_label, start, when, advanceEnds) => {
    const { count } = makeWorld();
    let finishAdvance!: () => void;
    let finish = when === 'before' ? await start() : undefined;
    await cutOff(() => new Promise<void>((resolve) => (finishAdvance = resolve)));
    finish ??= await start();
    if (advanceEnds) finishAdvance();
    await Bun.sleep(0);
    const cutOffAt = Date.now();
    for (const age of [LEDGER_ENTRY_MAX_AGE_MS - 1000, LEDGER_ENTRY_MAX_AGE_MS + 1000]) {
      setSystemTime(new Date(cutOffAt + age));
      expect(await count()).toBe(1);
    }
    setSystemTime(new Date(cutOffAt + 4 * LEDGER_ENTRY_MAX_AGE_MS));
    expect(await count()).toBe(1);
    await finish();
    expect(await count()).toBe(0);
  });
});
