import { describe, expect, test } from 'bun:test';
import {
  getDecisionList,
  requestDecisionInboxReconcile,
  runDecisionInboxSync,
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
        countBudgetHalts: async () => 0,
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
        countBudgetHalts: async () => 0,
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
