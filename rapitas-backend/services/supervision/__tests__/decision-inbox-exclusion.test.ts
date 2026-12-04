import { describe, expect, test } from 'bun:test';
import {
  applyInboxExclusions,
  reconcileInboxExclusions,
  releaseInboxExclusion,
} from '../decision-inbox-exclusion';
import type { DecisionItem, ExclusionStore } from '../decision-inbox-types';

/**
 * In-memory store following the same ownership rule as the Prisma one:
 * `excluded` is the Task column, `marks` the audit rows in id order.
 */
function memoryStore(initiallyExcluded: number[] = []) {
  const excluded = new Set(initiallyExcluded);
  const marks: Array<{ taskId: number; type: 'exclude' | 'release' | 'invalidate' }> = [];
  const owns = (id: number) => {
    const mine = marks.filter((m) => m.taskId === id);
    return mine.at(-1)?.type === 'exclude';
  };
  const store: ExclusionStore = {
    exclude: async (id) => {
      if (excluded.has(id)) return false;
      excluded.add(id);
      marks.push({ taskId: id, type: 'exclude' });
      return true;
    },
    releaseIfOwned: async (id) => {
      if (!owns(id)) return false;
      const cleared = excluded.delete(id);
      marks.push({ taskId: id, type: 'release' });
      return cleared;
    },
    listOwnedTaskIds: async () => [...new Set(marks.map((m) => m.taskId))].filter(owns),
  };
  /** A person's explicit PATCH: sets the flag and writes the invalidation. */
  const personSets = (id: number, value: boolean) => {
    if (value) excluded.add(id);
    else excluded.delete(id);
    marks.push({ taskId: id, type: 'invalidate' });
  };
  return { store, excluded, marks, personSets };
}

const item = (taskId: number): DecisionItem => ({
  taskId,
  kind: 'specDecision',
  summary: 's',
  recommended: '',
  recommendedReason: '',
});
const none = new Set<number>();

describe('applyInboxExclusions', () => {
  test('excludes the task and records that the inbox did it', async () => {
    const m = memoryStore();
    expect(await applyInboxExclusions([item(1)], m.store)).toEqual([1]);
    expect(m.excluded.has(1)).toBe(true);
    expect(m.marks).toEqual([{ taskId: 1, type: 'exclude' }]);
  });

  test('a task a person already excluded gets no mark', async () => {
    const m = memoryStore([2]);
    expect(await applyInboxExclusions([item(2)], m.store)).toEqual([]);
    expect(m.marks).toEqual([]);
  });

  test('applying twice records once', async () => {
    const m = memoryStore();
    await applyInboxExclusions([item(3)], m.store);
    await applyInboxExclusions([item(3)], m.store);
    expect(m.marks).toHaveLength(1);
  });

  test('two items for one task exclude it once', async () => {
    const m = memoryStore();
    await applyInboxExclusions([item(4), { ...item(4), kind: 'securitySpec' }], m.store);
    expect(m.marks).toHaveLength(1);
  });
});

describe('releaseInboxExclusion', () => {
  test('restores only an exclusion the inbox set', async () => {
    const m = memoryStore();
    await applyInboxExclusions([item(1)], m.store);
    expect(await releaseInboxExclusion(1, m.store)).toBe(true);
    expect(m.excluded.has(1)).toBe(false);
  });

  test('leaves a human-set exclusion alone', async () => {
    const m = memoryStore([2]);
    await applyInboxExclusions([item(2)], m.store);
    expect(await releaseInboxExclusion(2, m.store)).toBe(false);
    expect(m.excluded.has(2)).toBe(true);
  });

  test('a person re-setting false→true after the inbox excluded keeps their exclusion', async () => {
    const m = memoryStore();
    await applyInboxExclusions([item(5)], m.store);
    m.personSets(5, false);
    m.personSets(5, true);
    expect(await releaseInboxExclusion(5, m.store)).toBe(false);
    expect(m.excluded.has(5)).toBe(true);
  });
});

describe('reconcileInboxExclusions', () => {
  test('releases tasks that left the inbox and keeps those still in it', async () => {
    const m = memoryStore([9]); // 9 is a person's exclusion
    await applyInboxExclusions([item(1), item(2), item(9)], m.store);
    const released = await reconcileInboxExclusions(
      { items: [item(2)], unknownTaskIds: none },
      m.store,
    );
    expect(released).toEqual([1]);
    expect(m.excluded.has(1)).toBe(false);
    expect(m.excluded.has(2)).toBe(true);
    expect(m.excluded.has(9)).toBe(true);
  });

  test('a task whose PR could not be judged keeps its exclusion', async () => {
    const m = memoryStore();
    await applyInboxExclusions([item(7)], m.store);
    const released = await reconcileInboxExclusions(
      { items: [], unknownTaskIds: new Set([7]) },
      m.store,
    );
    expect(released).toEqual([]);
    expect(m.excluded.has(7)).toBe(true);
  });
});
