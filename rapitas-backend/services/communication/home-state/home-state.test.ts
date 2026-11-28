/**
 * home-state.test
 *
 * Task 1579: the fingerprint changes only for values Home displays, and the
 * watcher broadcasts on change or every 15 s, only while someone listens.
 * Dependencies are injected; no module is mocked.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { readHomeStateFingerprint, type HomeStateSources } from './home-state-fingerprint';
import {
  createHomeStateWatcher,
  startHomeStateWatcher,
  stopHomeStateWatcher,
  type HomeStateWatcherDeps,
} from './home-state-watcher';

const NOW = new Date('2026-11-29T00:00:00.000Z');

function fixture() {
  const rows = {
    themeAutoRun: [{ themeId: 1, status: 'running', currentTaskId: 5, processedCount: 0 }],
    task: [{ id: 5, title: 'a', status: 'in-progress', workflowStatus: 'draft' }],
    queue: [{ id: 1, taskId: 5, status: 'running', currentPhase: 'research' }],
    maxTransitionId: 10 as number | null,
    live: [
      {
        id: 100,
        status: 'running',
        heartbeatAt: new Date(NOW.getTime() - 10_000) as Date | null,
        question: null as string | null,
        session: { status: 'running' },
      },
    ],
    interrupted: [{ id: 90 }],
    activeIds: [100],
    restartWait: false,
    now: NOW,
  };
  const sources: HomeStateSources = {
    db: {
      themeAutoRun: { findMany: async () => rows.themeAutoRun },
      task: { findMany: async () => rows.task },
      workflowQueueItem: { findMany: async () => rows.queue },
      workflowTransition: { aggregate: async () => ({ _max: { id: rows.maxTransitionId } }) },
      agentExecution: {
        findMany: async (args) =>
          (args as { where: { status: unknown } }).where.status === 'interrupted'
            ? rows.interrupted
            : rows.live,
      },
    },
    getActiveExecutionIds: async () => rows.activeIds,
    isRestartWait: () => rows.restartWait,
    now: () => rows.now,
  };
  return { rows, read: () => readHomeStateFingerprint(sources) };
}

type Rows = ReturnType<typeof fixture>['rows'];

describe('readHomeStateFingerprint', () => {
  it('is stable for identical state', async () => {
    const { read } = fixture();
    expect(await read()).toEqual(await read());
  });

  it('ignores a heartbeat-only update', async () => {
    const { rows, read } = fixture();
    const before = await read();
    rows.live[0].heartbeatAt = NOW;
    rows.now = new Date(NOW.getTime() + 20_000);
    expect(await read()).toEqual(before);
  });

  it('changes executions when a heartbeat goes stale with no write', async () => {
    const { rows, read } = fixture();
    const before = await read();
    rows.now = new Date(NOW.getTime() + 6 * 60_000);
    const after = await read();
    expect(after.executions).not.toBe(before.executions);
    expect(after.tasks).toBe(before.tasks);
  });

  const taskChanges: Array<[string, (r: Rows) => void]> = [
    ['auto-run status', (r) => (r.themeAutoRun[0].status = 'paused')],
    ['processed count', (r) => (r.themeAutoRun[0].processedCount = 1)],
    ['workflow status', (r) => (r.task[0].workflowStatus = 'research_done')],
    ['task leaving the open set', (r) => (r.task = [])],
    ['queue item', (r) => (r.queue[0].currentPhase = 'verify')],
    ['workflow transition', (r) => (r.maxTransitionId = 11)],
    ['restart wait', (r) => (r.restartWait = true)],
  ];
  it.each(taskChanges)('changes tasks on %s', async (_label, mutate) => {
    const { rows, read } = fixture();
    const before = await read();
    mutate(rows);
    const after = await read();
    expect(after.tasks).not.toBe(before.tasks);
    expect(after.executions).toBe(before.executions);
  });

  const executionChanges: Array<[string, (r: Rows) => void]> = [
    ['execution status', (r) => (r.live[0].status = 'waiting_for_input')],
    ['a question', (r) => (r.live[0].question = 'which?')],
    ['an interrupted row', (r) => (r.interrupted = [{ id: 90 }, { id: 91 }])],
    ['the active registration', (r) => (r.activeIds = [100, -5])],
  ];
  it.each(executionChanges)('changes executions on %s', async (_label, mutate) => {
    const { rows, read } = fixture();
    const before = await read();
    mutate(rows);
    const after = await read();
    expect(after.executions).not.toBe(before.executions);
    expect(after.tasks).toBe(before.tasks);
  });

  it('does not depend on the order of active ids', async () => {
    const { rows, read } = fixture();
    rows.activeIds = [2, 1];
    const before = await read();
    rows.activeIds = [1, 2];
    expect(await read()).toEqual(before);
  });

  it('moves the tasks hash every 30 s while a restart wait is on', async () => {
    const { rows, read } = fixture();
    rows.restartWait = true;
    const before = await read();
    rows.now = new Date(NOW.getTime() + 30_000);
    expect((await read()).tasks).not.toBe(before.tasks);
  });

  it('handles an empty database', async () => {
    const { rows, read } = fixture();
    Object.assign(rows, { themeAutoRun: [], task: [], queue: [], live: [], interrupted: [] });
    rows.maxTransitionId = null;
    rows.activeIds = [];
    const result = await read();
    expect(result.tasks.length).toBeGreaterThan(0);
    expect(result.executions.length).toBeGreaterThan(0);
  });
});

describe('createHomeStateWatcher', () => {
  function harness() {
    const state = { clients: 1, now: 0, value: { tasks: 'a', executions: 'b' }, reads: 0 };
    const sent: unknown[] = [];
    const deps: HomeStateWatcherDeps = {
      clientCount: () => state.clients,
      fingerprint: async () => {
        state.reads += 1;
        return state.value;
      },
      broadcast: (data) => sent.push(data),
      now: () => state.now,
    };
    return { state, sent, deps };
  }

  it('reads nothing with no client', async () => {
    const { state, sent, deps } = harness();
    state.clients = 0;
    await createHomeStateWatcher(deps).tick();
    expect(state.reads).toBe(0);
    expect(sent).toEqual([]);
  });

  it('sends on change, stays quiet otherwise, and repeats every 15 s', async () => {
    const { state, sent, deps } = harness();
    const watcher = createHomeStateWatcher(deps);
    await watcher.tick();
    state.now = 5_000;
    await watcher.tick();
    expect(sent.length).toBe(1);
    state.value = { tasks: 'c', executions: 'b' };
    state.now = 10_000;
    await watcher.tick();
    expect(sent.length).toBe(2);
    state.now = 25_000;
    await watcher.tick();
    expect(sent).toEqual([
      { tasks: 'a', executions: 'b' },
      { tasks: 'c', executions: 'b' },
      { tasks: 'c', executions: 'b' },
    ]);
  });

  it('sends at once to a client that arrives after everyone left', async () => {
    const { state, sent, deps } = harness();
    const watcher = createHomeStateWatcher(deps);
    await watcher.tick();
    state.clients = 0;
    await watcher.tick();
    state.clients = 1;
    state.now = 5_000;
    await watcher.tick();
    expect(sent.length).toBe(2);
  });

  it('does not start a second read while one is running', async () => {
    const { sent, deps } = harness();
    let reads = 0;
    let finish!: (value: { tasks: string; executions: string }) => void;
    deps.fingerprint = () => {
      reads += 1;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const watcher = createHomeStateWatcher(deps);
    const first = watcher.tick();
    await watcher.tick();
    expect(reads).toBe(1);
    finish({ tasks: 'a', executions: 'b' });
    await first;
    expect(sent.length).toBe(1);
  });

  it('sends nothing when the read fails, and recovers on the next tick', async () => {
    const { sent, deps } = harness();
    let fail = true;
    deps.fingerprint = async () => {
      if (fail) throw new Error('database is closed');
      return { tasks: 'a', executions: 'b' };
    };
    const watcher = createHomeStateWatcher(deps);
    await watcher.tick();
    expect(sent).toEqual([]);
    fail = false;
    await watcher.tick();
    expect(sent.length).toBe(1);
  });

  describe('start', () => {
    afterEach(() => stopHomeStateWatcher());

    it('creates one timer however often it is called', () => {
      const original = globalThis.setInterval;
      let timers = 0;
      globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
        timers += 1;
        return original(...args);
      }) as typeof setInterval;
      try {
        startHomeStateWatcher(harness().deps);
        startHomeStateWatcher(harness().deps);
      } finally {
        globalThis.setInterval = original;
      }
      expect(timers).toBe(1);
    });
  });

  it('is part of the startup warm-up', async () => {
    const source = await Bun.file(
      new URL('../../system/startup-warmup.ts', import.meta.url),
    ).text();
    expect(source).toContain("['home-state-watcher'");
  });
});
