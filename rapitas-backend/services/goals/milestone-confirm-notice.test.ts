/**
 * milestone-confirm-notice.test
 *
 * The rules of the achievement-confirmation notice, with an in-memory store
 * and notifier (no database).
 */
import { describe, expect, test } from 'bun:test';
import {
  MILESTONE_CONFIRM_TYPE,
  notifyMilestoneConfirmForTask,
  notifyReadyMilestones,
  type ConfirmMilestone,
  type ConfirmNotify,
  type ConfirmStore,
} from './milestone-confirm-notice';

type Params = Parameters<ConfirmNotify>[0];

function milestone(
  id: number,
  statuses: string[],
  over: Partial<ConfirmMilestone> = {},
): ConfirmMilestone {
  return {
    id,
    name: `節目${id}`,
    status: 'open',
    projectId: 7,
    tasks: statuses.map((status) => ({ status })),
    ...over,
  };
}

/** Task id N belongs to milestone `taskMilestones[N]`. */
function world(
  milestones: ConfirmMilestone[],
  taskMilestones: Record<number, number | null> = { 1: milestones[0]?.id ?? null },
) {
  const sent: Params[] = [];
  const store: ConfirmStore = {
    findMilestoneIdForTask: async (taskId) => taskMilestones[taskId] ?? null,
    loadMilestone: async (id) => milestones.find((m) => m.id === id) ?? null,
    listOpenMilestoneIds: async () =>
      milestones.filter((m) => m.status === 'open').map((m) => m.id),
    hasNotice: async (metadata) => sent.some((s) => JSON.stringify(s.metadata) === metadata),
  };
  const notify: ConfirmNotify = async (params) => {
    sent.push(params);
  };
  return { sent, store, notify };
}

describe('milestone confirm notice', () => {
  test('scene 1: creates one notice linking to the goal detail', async () => {
    const w = world([milestone(3, ['done', 'done'])]);
    await notifyMilestoneConfirmForTask(1, w);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toEqual({
      type: MILESTONE_CONFIRM_TYPE,
      title: 'マイルストーンの達成を確認してください',
      message: '「節目3」のタスクがすべて終わりました。達成できたか確かめてください',
      link: '/goals/detail?id=7',
      metadata: { milestoneId: 3 },
    });
  });

  test('scene 2: does not create a second notice', async () => {
    const w = world([milestone(3, ['done'])]);
    await notifyMilestoneConfirmForTask(1, w);
    await notifyMilestoneConfirmForTask(1, w);
    await notifyReadyMilestones(w);
    expect(w.sent).toHaveLength(1);
  });

  test('scene 3: unfinished task keeps it silent', async () => {
    for (const open of ['todo', 'in-progress', 'blocked']) {
      const w = world([milestone(3, ['done', open])]);
      await notifyMilestoneConfirmForTask(1, w);
      await notifyReadyMilestones(w);
      expect(w.sent).toHaveLength(0);
    }
  });

  test('scene 4: reached or paused milestone is skipped', async () => {
    for (const status of ['reached', 'paused']) {
      const w = world([milestone(3, ['done'], { status })]);
      await notifyMilestoneConfirmForTask(1, w);
      await notifyReadyMilestones(w);
      expect(w.sent).toHaveLength(0);
    }
  });

  test('scene 5: no linked task, no notice', async () => {
    const w = world([milestone(3, [])]);
    await notifyReadyMilestones(w);
    expect(w.sent).toHaveLength(0);
  });

  test('all cancelled creates nothing', async () => {
    const w = world([milestone(3, ['cancelled', 'cancelled'])]);
    await notifyReadyMilestones(w);
    expect(w.sent).toHaveLength(0);
  });

  test('one done plus cancelled creates a notice', async () => {
    const w = world([milestone(3, ['done', 'cancelled'])]);
    await notifyMilestoneConfirmForTask(1, w);
    expect(w.sent).toHaveLength(1);
  });

  test('task without a milestone is ignored', async () => {
    const w = world([milestone(3, ['done'])], { 1: null });
    await notifyMilestoneConfirmForTask(1, w);
    await notifyMilestoneConfirmForTask(999, w);
    expect(w.sent).toHaveLength(0);
  });

  test('concurrent calls create one notice', async () => {
    const w = world([milestone(3, ['done', 'done'])], { 1: 3, 2: 3 });
    const read = w.store.hasNotice;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    // Both reads are held until both calls have had the chance to start theirs.
    w.store.hasNotice = async (metadata) => {
      const found = await read(metadata);
      await gate;
      return found;
    };
    const calls = [notifyMilestoneConfirmForTask(1, w), notifyMilestoneConfirmForTask(2, w)];
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all(calls);
    expect(w.sent).toHaveLength(1);
  });

  test('a failed call does not block the next one', async () => {
    const w = world([milestone(3, ['done'])]);
    let attempts = 0;
    const notify: ConfirmNotify = async (params) => {
      if (++attempts === 1) throw new Error('write failed');
      await w.notify(params);
    };
    const deps = { store: w.store, notify };
    await Promise.all([
      notifyMilestoneConfirmForTask(1, deps),
      notifyMilestoneConfirmForTask(1, deps),
    ]);
    expect(w.sent).toHaveLength(1);
  });

  test('notice of milestone 1 does not suppress milestone 12', async () => {
    for (const order of [
      [1, 12],
      [12, 1],
    ]) {
      const w = world([milestone(order[0]!, ['done']), milestone(order[1]!, ['done'])]);
      await notifyReadyMilestones(w);
      expect(w.sent.map((s) => s.metadata?.milestoneId)).toEqual(order);
    }
  });

  test('store failures never throw and the sweep continues', async () => {
    const w = world([milestone(3, ['done']), milestone(4, ['done'])]);
    const load = w.store.loadMilestone;
    w.store.loadMilestone = async (id) => {
      if (id === 3) throw new Error('read failed');
      return load(id);
    };
    await notifyReadyMilestones(w);
    expect(w.sent.map((s) => s.metadata?.milestoneId)).toEqual([4]);

    const broken = async () => {
      throw new Error('db down');
    };
    w.store.findMilestoneIdForTask = broken;
    w.store.listOpenMilestoneIds = broken;
    await notifyMilestoneConfirmForTask(1, w);
    await notifyReadyMilestones(w);
    expect(w.sent).toHaveLength(1);
  });
});
