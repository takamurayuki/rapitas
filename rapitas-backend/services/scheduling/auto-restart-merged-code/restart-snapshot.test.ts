/**
 * restart-snapshot.test
 *
 * Case table for the restart-only count: a registration with no substance stops
 * counting after the grace period, one backed by a running execution, a running
 * queue item or a live child keeps counting. Dependencies are injected; the fake
 * database really applies `where`, so a wrong query shows up here.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { currentWorkspaceId, runInWorkspace } from '../../tenancy/workspace-context';
import type { ActiveExecutionEntry } from '../../agents/resumable-execution/current-active-task-ids';
import { isSnapshotBusy } from './boundary-policy';
import {
  SUBSTANCELESS_GRACE_MS,
  createRestartSnapshotReader,
  type RestartSnapshotDeps,
} from './restart-snapshot';

interface ExecutionRow {
  id: number;
  status: string;
  taskId: number;
}

type Failure = 'diagnose' | 'db' | 'queue' | 'pid';

/** A world the reader observes; tests mutate it between reads. */
function makeWorld() {
  const world = {
    now: 1_000_000,
    entries: [] as ActiveExecutionEntry[],
    executions: [] as ExecutionRow[],
    queue: [] as Array<{ taskId: number; status: string }>,
    children: [] as Array<number | null>,
    failing: null as Failure | null,
    warnings: [] as string[],
    diagnoseCalls: 0,
    workspaces: [] as Array<number | null>,
    base: { activeExecutionsDegraded: false } as { activeExecutionsDegraded: boolean },
    baseCount: null as number | null,
    /** Holds the next queue query after it has taken its result. */
    hold: null as null | { reached: () => void; release: Promise<void> },
  };
  const deps: RestartSnapshotDeps = {
    diagnose: async () => {
      world.diagnoseCalls += 1;
      world.workspaces.push(currentWorkspaceId());
      if (world.failing === 'diagnose') throw new Error('diagnose down');
      return { collectedAt: new Date(world.now).toISOString(), entries: world.entries };
    },
    loadDb: async () => ({
      agentExecution: {
        findMany: async ({ where }) => {
          world.workspaces.push(currentWorkspaceId());
          if (world.failing === 'db') throw new Error('db down');
          const ids = (where.id as { in: number[] } | undefined)?.in;
          const taskIds = (where.session as { config: { taskId: { in: number[] } } } | undefined)
            ?.config.taskId.in;
          return world.executions
            .filter((row) => !ids || ids.includes(row.id))
            .filter((row) => !where.status || row.status === where.status)
            .filter((row) => !taskIds || taskIds.includes(row.taskId))
            .map((row) => ({
              id: row.id,
              status: row.status,
              session: { config: { taskId: row.taskId } },
            }));
        },
      },
      workflowQueueItem: {
        findMany: async ({ where }) => {
          if (world.failing === 'queue') throw new Error('queue down');
          const taskIds = (where.taskId as { in: number[] }).in;
          const result = world.queue
            .filter((row) => !where.status || row.status === where.status)
            .filter((row) => taskIds.includes(row.taskId));
          const hold = world.hold;
          world.hold = null;
          if (hold) {
            hold.reached();
            await hold.release;
          }
          return result;
        },
      },
    }),
    listCliChildTaskIds: () => {
      if (world.failing === 'pid') throw new Error('pid down');
      return world.children;
    },
    now: () => world.now,
    warn: (_fields, message) => void world.warnings.push(message),
  };
  const reader = createRestartSnapshotReader(deps);
  const readBase = async () => ({
    activeExecutions: world.baseCount ?? world.entries.length,
    runningExecutions: 0,
    queueDepth: 0,
    isShuttingDown: false,
    activeExecutionsDegraded: world.base.activeExecutionsDegraded,
  });
  const read = () => reader(readBase);
  const count = async () => (await read()).activeExecutions;
  /** Observe once, let `ms` pass, observe again. */
  const countAfter = async (ms: number) => {
    await read();
    world.now += ms;
    return count();
  };
  /** Start a read that observes the current world and finishes only when released. */
  const startStaleRead = async () => {
    let reached = () => {};
    let release = () => {};
    const isReached = new Promise<void>((resolve) => (reached = resolve));
    world.hold = { reached, release: new Promise<void>((resolve) => (release = resolve)) };
    const result = count();
    await isReached;
    return () => {
      release();
      return result;
    };
  };
  return { world, reader, read, readBase, count, countAfter, startStaleRead };
}

const entry = (
  id: number,
  registeredAt: string | null = '2026-12-04T04:00:00.000Z',
  source: ActiveExecutionEntry['sources'][number]['source'] = 'ledger',
): ActiveExecutionEntry => ({ id, sources: [{ source, registeredAt }] });

describe('grace period', () => {
  test.each([
    ['29m59s', SUBSTANCELESS_GRACE_MS - 1000, 1],
    ['exactly 30m', SUBSTANCELESS_GRACE_MS, 0],
  ])('a registration with no substance after %s', async (_label, ms, expected) => {
    const { world, countAfter } = makeWorld();
    world.entries = [entry(-5)];
    expect(await countAfter(ms)).toBe(expected);
  });

  test('the grace period is 30 minutes', () => {
    expect(SUBSTANCELESS_GRACE_MS).toBe(30 * 60 * 1000);
  });

  test('starts at the first observation, not at the registration time', async () => {
    const { world, count } = makeWorld();
    world.entries = [entry(-5, '2020-01-01T00:00:00.000Z')];
    expect(await count()).toBe(1);
  });

  test('warns once per excluded registration and the result is no longer busy', async () => {
    const { world, read, countAfter } = makeWorld();
    world.entries = [entry(-5)];
    expect(await countAfter(SUBSTANCELESS_GRACE_MS)).toBe(0);
    const snapshot = await read();
    expect(world.warnings).toHaveLength(1);
    expect(isSnapshotBusy(snapshot)).toBe(false);
  });
});

describe('what keeps a registration counted', () => {
  type World = ReturnType<typeof makeWorld>['world'];
  test.each<[string, number, (w: World) => void, number]>([
    [
      'its own execution row is running',
      11,
      (w) => w.executions.push({ id: 11, status: 'running', taskId: 5 }),
      1,
    ],
    [
      'another execution of the same task is running (negative id)',
      -5,
      (w) => w.executions.push({ id: 12, status: 'running', taskId: 5 }),
      1,
    ],
    [
      'another execution of the same task is running (positive id)',
      11,
      (w) =>
        w.executions.push(
          { id: 11, status: 'completed', taskId: 5 },
          { id: 12, status: 'running', taskId: 5 },
        ),
      1,
    ],
    ['a queue item is running', -5, (w) => w.queue.push({ taskId: 5, status: 'running' }), 1],
    [
      'a queue item of the row task is running (positive id)',
      11,
      (w) => {
        w.executions.push({ id: 11, status: 'failed', taskId: 5 });
        w.queue.push({ taskId: 5, status: 'running' });
      },
      1,
    ],
    ['a live cli child belongs to the task', -5, (w) => w.children.push(5), 1],
    ['a live cli child has no task id', -5, (w) => w.children.push(null), 1],
    [
      'only a queued item and a completed execution exist',
      -5,
      (w) => {
        w.queue.push({ taskId: 5, status: 'queued' });
        w.executions.push({ id: 11, status: 'completed', taskId: 5 });
      },
      0,
    ],
    [
      'the execution is only waiting for input',
      11,
      (w) => w.executions.push({ id: 11, status: 'waiting_for_input', taskId: 5 }),
      0,
    ],
    ['the substance belongs to another task', -5, (w) => w.children.push(6), 0],
    ['the execution row does not exist', 99, () => {}, 0],
  ])('%s', async (_label, id, arrange, expected) => {
    const { world, countAfter } = makeWorld();
    world.entries = [entry(id)];
    arrange(world);
    expect(await countAfter(SUBSTANCELESS_GRACE_MS * 2)).toBe(expected);
  });

  test('a mix leaves only the registrations with substance', async () => {
    const { world, countAfter } = makeWorld();
    world.entries = [entry(-5), entry(-6), entry(-7)];
    world.queue = [{ taskId: 6, status: 'running' }];
    expect(await countAfter(SUBSTANCELESS_GRACE_MS)).toBe(1);
    expect(world.warnings).toHaveLength(2);
  });

  test('a registration that appears during the exclusion is still counted', async () => {
    const { world, count, countAfter } = makeWorld();
    world.entries = [entry(-5)];
    expect(await countAfter(SUBSTANCELESS_GRACE_MS)).toBe(0);
    // The base was read before the new registration; the later diagnosis has it.
    world.baseCount = 1;
    world.entries = [entry(-5), entry(-6)];
    expect(await count()).toBe(1);
  });

  test('never changes the registrations it observes', async () => {
    const { world, countAfter } = makeWorld();
    world.entries = [entry(-5)];
    const before = JSON.stringify(world.entries);
    await countAfter(SUBSTANCELESS_GRACE_MS);
    expect(JSON.stringify(world.entries)).toBe(before);
  });
});

describe('restarting the timer', () => {
  test('substance that comes back and goes away starts over', async () => {
    const { world, count, countAfter } = makeWorld();
    world.entries = [entry(-5)];
    await count();
    world.queue = [{ taskId: 5, status: 'running' }];
    world.now += SUBSTANCELESS_GRACE_MS;
    expect(await count()).toBe(1);
    world.queue = [];
    expect(await countAfter(SUBSTANCELESS_GRACE_MS - 1000)).toBe(1);
    world.now += 1000;
    expect(await count()).toBe(0);
  });

  test.each([
    ['registration time', entry(-5, '2026-12-04T05:00:00.000Z')],
    ['source set', entry(-5, '2026-12-04T04:00:00.000Z', 'runner')],
  ])('a changed %s is a new registration', async (_label, replacement) => {
    const { world, count, countAfter } = makeWorld();
    world.entries = [entry(-5)];
    expect(await countAfter(SUBSTANCELESS_GRACE_MS)).toBe(0);
    world.entries = [replacement];
    expect(await count()).toBe(1);
    expect(await countAfter(SUBSTANCELESS_GRACE_MS)).toBe(0);
    expect(world.warnings).toHaveLength(2);
  });

  test('a registration that left and returned starts over', async () => {
    const { world, count, countAfter } = makeWorld();
    world.entries = [entry(-5)];
    await count();
    world.entries = [entry(-6)];
    await count();
    world.entries = [entry(-5)];
    world.now += SUBSTANCELESS_GRACE_MS;
    expect(await count()).toBe(1);
    expect(await countAfter(SUBSTANCELESS_GRACE_MS)).toBe(0);
  });

  test('an unattributed child clears the timers but not the warned mark', async () => {
    const { world, count, countAfter } = makeWorld();
    world.entries = [entry(-5)];
    expect(await countAfter(SUBSTANCELESS_GRACE_MS)).toBe(0);
    world.children = [null];
    expect(await count()).toBe(1);
    world.children = [];
    expect(await count()).toBe(1);
    expect(await countAfter(SUBSTANCELESS_GRACE_MS)).toBe(0);
    expect(world.warnings).toHaveLength(1);
  });

  test('a base count of 0 skips the reads and forgets every timer', async () => {
    const { world, count } = makeWorld();
    world.entries = [entry(-5)];
    await count();
    world.baseCount = 0;
    world.diagnoseCalls = 0;
    expect(await count()).toBe(0);
    expect(world.diagnoseCalls).toBe(0);
    world.baseCount = null;
    world.now += SUBSTANCELESS_GRACE_MS;
    expect(await count()).toBe(1);
  });
});

describe('overlapping reads', () => {
  test.each(['キュー項目', '同じタスクの別実行', '登録 ID 自身の実行'])(
    '照会の途中で %s が running になると除外せず、猶予を取り直す',
    async (kind) => {
      const { world, count, startStaleRead } = makeWorld();
      const ownExecution = { id: 11, taskId: 5, status: 'pending' };
      const otherExecution = { id: 12, taskId: 5, status: 'pending' };
      const queueItem = { taskId: 5, status: 'queued' };
      const row =
        kind === 'キュー項目'
          ? queueItem
          : kind === '同じタスクの別実行'
            ? otherExecution
            : ownExecution;
      world.entries = [entry(row === ownExecution ? 11 : -5)];
      world.executions = [ownExecution, otherExecution];
      world.queue = [queueItem];
      await count();
      world.now += SUBSTANCELESS_GRACE_MS;
      const finishRead = await startStaleRead();
      row.status = 'running';
      expect(await finishRead()).toBe(1);
      expect(world.warnings).toHaveLength(0);
      row.status = 'completed';
      expect(await count()).toBe(1);
    },
  );

  test.each([
    ['タスクに紐づく', 5, 1],
    ['対応不明の', null, 2],
  ])('キュー照会中に起動した%s子プロセスを判定に反映する', async (_label, taskId, expected) => {
    const { world, count, startStaleRead } = makeWorld();
    world.entries = [entry(-5), entry(-6)];
    expect(await count()).toBe(2);
    const finishRead = await startStaleRead();
    world.now += SUBSTANCELESS_GRACE_MS;
    world.children = [taskId];
    expect(await finishRead()).toBe(expected);
    expect(world.warnings).toHaveLength(2 - expected);
    world.children = [];
    expect(await count()).toBe(expected);
    world.now += SUBSTANCELESS_GRACE_MS;
    expect(await count()).toBe(0);
    expect(world.warnings).toHaveLength(2);
  });

  test('最後の DB 照会後に running になったキュー項目は次の回で数える', async () => {
    const { world, count } = makeWorld();
    const queueItem = { taskId: 5, status: 'queued' };
    world.entries = [entry(-5)];
    world.queue = [queueItem];
    expect(await count()).toBe(1);
    world.now += SUBSTANCELESS_GRACE_MS;

    Object.defineProperty(world, 'children', {
      get() {
        queueItem.status = 'running';
        return [];
      },
    });

    expect(await count()).toBe(0);
    expect(await count()).toBe(1);
  });

  test('a stale observation applied after a newer one does not exclude', async () => {
    const { world, count, startStaleRead } = makeWorld();
    world.entries = [entry(-5)];
    await count();
    world.now += SUBSTANCELESS_GRACE_MS;
    const finishStale = await startStaleRead();
    world.queue = [{ taskId: 5, status: 'running' }];
    expect(await count()).toBe(1);
    // The newer read cleared the timer, so the older one can only start it again.
    expect(await finishStale()).toBe(1);
    expect(await count()).toBe(1);
    expect(world.warnings).toHaveLength(0);
  });

  test('a read that finishes after the count reached 0 does not exclude', async () => {
    const { world, count, startStaleRead } = makeWorld();
    world.entries = [entry(-5)];
    await count();
    world.now += SUBSTANCELESS_GRACE_MS;
    const finishStale = await startStaleRead();
    world.baseCount = 0;
    expect(await count()).toBe(0);
    expect(await finishStale()).toBe(1);
    expect(world.warnings).toHaveLength(0);
  });

  test('two reads of an expired registration warn once', async () => {
    const { world, count } = makeWorld();
    world.entries = [entry(-5)];
    await count();
    world.now += SUBSTANCELESS_GRACE_MS;
    expect(await Promise.all([count(), count()])).toEqual([0, 0]);
    expect(world.warnings).toHaveLength(1);
  });
});

describe('failures keep the raw count', () => {
  test.each<Failure>(['diagnose', 'db', 'queue', 'pid'])(
    'a failing %s read returns the base value, warns once and keeps the timer',
    async (failure) => {
      const { world, count } = makeWorld();
      world.entries = [entry(11)];
      world.executions = [{ id: 11, status: 'failed', taskId: 5 }];
      await count();
      world.failing = failure;
      world.now += SUBSTANCELESS_GRACE_MS;
      expect(await count()).toBe(1);
      expect(await count()).toBe(1);
      expect(world.warnings).toHaveLength(1);
      world.failing = null;
      expect(await count()).toBe(0);
      // A new failure streak is reported again.
      world.failing = failure;
      await count();
      expect(world.warnings).toHaveLength(3);
    },
  );

  test('a degraded base is returned as is, without further reads', async () => {
    const { world, readBase, read } = makeWorld();
    world.entries = [entry(-5)];
    world.base.activeExecutionsDegraded = true;
    expect(await read()).toEqual(await readBase());
    expect(world.diagnoseCalls).toBe(0);
  });

  test('a failing base read is not swallowed', async () => {
    const { reader } = makeWorld();
    const failingBase = async (): Promise<{
      activeExecutions: number;
      activeExecutionsDegraded: boolean;
    }> => {
      throw new Error('base down');
    };
    await expect(reader(failingBase)).rejects.toThrow('base down');
  });
});

test('observes across every workspace even when called inside one', async () => {
  const { world, count } = makeWorld();
  world.entries = [entry(11)];
  await runInWorkspace(7, count);
  expect(world.workspaces.length).toBeGreaterThan(1);
  expect(world.workspaces.every((id) => id === null)).toBe(true);
});

describe('wiring', () => {
  test.each(['index.ts', 'deploy-now.ts'])(
    '%s reads through the restart snapshot',
    async (file) => {
      const source = await Bun.file(join(import.meta.dir, file)).text();
      expect(source).toContain('readRestartSnapshot(getAgentSystemSnapshot)');
      expect(source).not.toContain('await getAgentSystemSnapshot()');
      expect(source).not.toContain('getSnapshot: getAgentSystemSnapshot');
    },
  );
});
