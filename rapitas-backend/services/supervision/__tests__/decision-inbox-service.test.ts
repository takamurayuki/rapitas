import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  getDecisionList,
  requestDecisionInboxReconcile,
  runDecisionInboxSync,
  startDecisionInboxScheduler,
  stopDecisionInboxScheduler,
  syncDecisionInbox,
  type DecisionInboxDeps,
} from '../decision-inbox-service';
import {
  BUDGET_COST_HALT_REASON,
  MAX_INBOX_ROWS,
  type ExclusionStore,
} from '../decision-inbox-types';
import { fakeInboxStore, openPr, prCandidate } from './decision-inbox-fakes';

/** Exclusion store that records calls; `owned` is what listOwnedTaskIds reports. */
function recordingStore(owned: number[] = []) {
  const excluded: number[] = [];
  const released: number[] = [];
  const store: ExclusionStore = {
    exclude: async (id) => (excluded.push(id), true),
    releaseIfOwned: async (id) => (released.push(id), true),
    listOwnedTaskIds: async () => owned,
  };
  return { store, excluded, released };
}

const halted = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    title: `t${i}`,
    haltReason: BUDGET_COST_HALT_REASON,
  }));

describe('runDecisionInboxSync', () => {
  test('excludes every pending task, including those beyond the display cap', async () => {
    const r = recordingStore();
    const deps: DecisionInboxDeps = {
      inbox: fakeInboxStore({ findHaltedTasks: async () => halted(MAX_INBOX_ROWS + 1) }),
      exclusions: r.store,
      fetchState: async () => openPr([]),
    };
    await runDecisionInboxSync(deps);
    expect(r.excluded).toHaveLength(MAX_INBOX_ROWS + 1);
    expect((await getDecisionList(deps)).items).toHaveLength(MAX_INBOX_ROWS);
  });

  test('releases owned tasks that left the inbox, but not one whose PR lookup failed', async () => {
    const r = recordingStore([1, 2, 3]);
    await runDecisionInboxSync({
      inbox: fakeInboxStore({
        findHaltedTasks: async () => [{ id: 1, title: 'c', haltReason: BUDGET_COST_HALT_REASON }],
        findOpenPrCandidates: async () => [prCandidate({ taskId: 3, prNumber: 3 })],
      }),
      exclusions: r.store,
      fetchState: async () => {
        throw new Error('gh down');
      },
    });
    expect(r.released).toEqual([2]);
  });

  test('a GET (getDecisionList) never writes', async () => {
    const r = recordingStore([5]);
    await getDecisionList({
      inbox: fakeInboxStore({ findHaltedTasks: async () => halted(2) }),
      exclusions: r.store,
      fetchState: async () => openPr([]),
    });
    expect(r.excluded).toEqual([]);
    expect(r.released).toEqual([]);
  });
});

describe('syncDecisionInbox', () => {
  test('a request during a pass folds into one follow-up pass, never two at once', async () => {
    let running = 0;
    let maxRunning = 0;
    let passes = 0;
    let gate: () => void = () => {};
    const blocked = new Promise<void>((r) => (gate = r));
    const deps: DecisionInboxDeps = {
      inbox: fakeInboxStore({
        findHaltedTasks: async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          passes += 1;
          if (passes === 1) await blocked;
          running -= 1;
          return [];
        },
      }),
      exclusions: recordingStore().store,
      fetchState: async () => openPr([]),
    };
    const first = syncDecisionInbox(deps);
    const second = syncDecisionInbox(deps);
    const third = syncDecisionInbox(deps);
    gate();
    await Promise.all([first, second, third]);
    expect(maxRunning).toBe(1);
    expect(passes).toBe(2);
  });

  test('a failing reconcile request is swallowed, and the next one runs', async () => {
    let calls = 0;
    const deps: DecisionInboxDeps = {
      inbox: fakeInboxStore({
        findHaltedTasks: async () => {
          calls += 1;
          if (calls === 1) throw new Error('db down');
          return [];
        },
      }),
      exclusions: recordingStore().store,
      fetchState: async () => openPr([]),
    };
    requestDecisionInboxReconcile('test', deps);
    await new Promise((r) => setTimeout(r, 10));
    await syncDecisionInbox(deps);
    expect(calls).toBe(2);
  });
});

// Task 1537 verify F6: the timer itself, with injected collaborators.
describe('startDecisionInboxScheduler', () => {
  afterEach(() => stopDecisionInboxScheduler());
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const counting = (failFirst = false) => {
    let passes = 0;
    const deps: DecisionInboxDeps = {
      inbox: fakeInboxStore({
        findHaltedTasks: async () => {
          passes += 1;
          if (failFirst && passes === 1) throw new Error('db down');
          return [];
        },
      }),
      exclusions: recordingStore().store,
      fetchState: async () => openPr([]),
    };
    return { deps, passes: () => passes };
  };

  test('runs one pass at once, then on every tick; a second start adds no timer', async () => {
    const c = counting();
    startDecisionInboxScheduler(40, c.deps);
    startDecisionInboxScheduler(40, c.deps);
    await sleep(10);
    expect(c.passes()).toBe(1);
    // The second start ran no pass of its own: one immediate pass, one timer.
    await sleep(150);
    expect(c.passes()).toBeGreaterThanOrEqual(2);
  });

  test('a failed pass does not stop the timer, and stop() ends it', async () => {
    const c = counting(true);
    startDecisionInboxScheduler(30, c.deps);
    await sleep(150);
    const seen = c.passes();
    expect(seen).toBeGreaterThanOrEqual(2);
    stopDecisionInboxScheduler();
    await sleep(70);
    expect(c.passes()).toBe(seen);
  });

  test('the production startup registers the scheduler', () => {
    const src = readFileSync(join(import.meta.dir, '../../system/startup-warmup.ts'), 'utf8');
    expect(src).toContain("['decision-inbox-scheduler', () => startDecisionInboxScheduler()]");
  });
});

// Task 1537 verify F1: the release re-judges PRs right before it, and passes what it saw.
describe('the pre-release confirmation', () => {
  test('a PR that now waits on a person (or cannot be judged) keeps the exclusion', async () => {
    const released: Array<[number, string | undefined]> = [];
    const store: ExclusionStore = {
      exclude: async () => true,
      releaseIfOwned: async (id, _r, expected) => (released.push([id, expected]), true),
      listOwnedTaskIds: async () => [1, 2],
      confirmReleasable: async (id) => (id === 1 ? null : 'material-2'),
    };
    const r = await runDecisionInboxSync({
      inbox: fakeInboxStore(),
      exclusions: store,
      fetchState: async () => openPr([]),
    });
    expect(r.released).toEqual([2]);
    expect(released).toEqual([[2, 'material-2']]);
  });
});
