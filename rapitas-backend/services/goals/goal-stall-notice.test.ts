/**
 * goal-stall-notice tests
 *
 * Covers the seven scenes of task 2181: a goal with unfinished work that has
 * not moved for 7 days gets exactly one notification per stall.
 */
import { describe, it, expect } from 'bun:test';
import {
  GOAL_STALL_DAYS,
  GOAL_STALL_TYPE,
  notifyStalledGoals,
  type StallGoal,
  type StallStore,
} from './goal-stall-notice';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-22T09:00:00+09:00');
const ago = (days: number, extraMs = 0) => new Date(NOW.getTime() - days * DAY - extraMs);

function goal(over: Partial<StallGoal> = {}): StallGoal {
  return {
    id: 5,
    name: 'AWS の学習',
    updatedAt: ago(30),
    tasks: [{ status: 'todo', parentId: null, updatedAt: ago(8) }],
    milestones: [],
    reflections: [],
    ...over,
  };
}

function setup(goals: StallGoal[], existing: Array<{ link: string; createdAt: Date }> = []) {
  const created: Array<{ type: string; title: string; message: string; link?: string }> = [];
  const store: StallStore = {
    loadGoals: async () => goals,
    hasNoticeSince: async (link, since) =>
      existing.some((n) => n.link === link && n.createdAt.getTime() > since.getTime()),
  };
  const notify = async (p: { type: string; title: string; message: string; link?: string }) => {
    created.push(p);
    existing.push({ link: p.link ?? '', createdAt: NOW });
  };
  return { created, store, notify, existing };
}

describe('notifyStalledGoals', () => {
  it('scene 1: notifies a goal stalled 8 days, with name, days and detail link', async () => {
    const { created, store, notify } = setup([goal()]);
    await notifyStalledGoals(NOW, { store, notify });
    expect(created).toHaveLength(1);
    expect(created[0].type).toBe(GOAL_STALL_TYPE);
    expect(created[0].message).toContain('AWS の学習');
    expect(created[0].message).toContain('8日');
    expect(created[0].link).toBe('/goals/detail?id=5');
  });

  it('scene 1 boundary: exactly 7 days notifies, 7 days minus 1 ms does not', async () => {
    expect(GOAL_STALL_DAYS).toBe(7);
    const at = setup([goal({ tasks: [{ status: 'todo', parentId: null, updatedAt: ago(7) }] })]);
    await notifyStalledGoals(NOW, at);
    expect(at.created).toHaveLength(1);
    const just = setup([
      goal({ tasks: [{ status: 'todo', parentId: null, updatedAt: ago(7, -1) }] }),
    ]);
    await notifyStalledGoals(NOW, just);
    expect(just.created).toHaveLength(0);
  });

  it('scene 2: a goal moved within 7 days is quiet (task, milestone or reflection)', async () => {
    const byTask = setup([
      goal({ tasks: [{ status: 'todo', parentId: null, updatedAt: ago(2) }] }),
    ]);
    const byMs = setup([goal({ milestones: [{ status: 'open', updatedAt: ago(1) }], tasks: [] })]);
    const byRef = setup([goal({ reflections: [{ createdAt: ago(3) }] })]);
    for (const s of [byTask, byMs, byRef]) {
      await notifyStalledGoals(NOW, s);
      expect(s.created).toHaveLength(0);
    }
  });

  it('last activity includes done tasks (finishing a task is movement)', async () => {
    const s = setup([
      goal({
        tasks: [
          { status: 'todo', parentId: null, updatedAt: ago(20) },
          { status: 'done', parentId: null, updatedAt: ago(1) },
        ],
      }),
    ]);
    await notifyStalledGoals(NOW, s);
    expect(s.created).toHaveLength(0);
  });

  it('scene 3: nothing unfinished means no notification', async () => {
    const s = setup([
      goal({
        tasks: [
          { status: 'done', parentId: null, updatedAt: ago(30) },
          { status: 'cancelled', parentId: null, updatedAt: ago(30) },
          { status: 'todo', parentId: 1, updatedAt: ago(30) },
        ],
        milestones: [{ status: 'reached', updatedAt: ago(30) }],
      }),
      goal({ id: 6, tasks: [], milestones: [] }),
    ]);
    await notifyStalledGoals(NOW, s);
    expect(s.created).toHaveLength(0);
  });

  it('scene 4: only paused milestones and no unfinished task is quiet', async () => {
    const s = setup([goal({ tasks: [], milestones: [{ status: 'paused', updatedAt: ago(30) }] })]);
    await notifyStalledGoals(NOW, s);
    expect(s.created).toHaveLength(0);
  });

  it('an open milestone alone (no tasks) is enough to notify', async () => {
    const s = setup([goal({ tasks: [], milestones: [{ status: 'open', updatedAt: ago(9) }] })]);
    await notifyStalledGoals(NOW, s);
    expect(s.created).toHaveLength(1);
  });

  it('scene 5: a second run without movement does not notify again', async () => {
    const s = setup([goal()]);
    await notifyStalledGoals(NOW, s);
    await notifyStalledGoals(new Date(NOW.getTime() + DAY), s);
    expect(s.created).toHaveLength(1);
  });

  it('scene 5: a notice for goal 15 does not suppress goal 5', async () => {
    const s = setup([goal()], [{ link: '/goals/detail?id=15', createdAt: ago(1) }]);
    await notifyStalledGoals(NOW, s);
    expect(s.created).toHaveLength(1);
  });

  it('scene 6: after movement and another 7 idle days a new notice is created', async () => {
    const s = setup(
      [goal({ tasks: [{ status: 'todo', parentId: null, updatedAt: ago(8) }] })],
      [{ link: '/goals/detail?id=5', createdAt: ago(20) }],
    );
    await notifyStalledGoals(NOW, s);
    expect(s.created).toHaveLength(1);
  });

  it('scene 7: a read failure creates nothing and does not throw', async () => {
    const { created, notify } = setup([]);
    const store: StallStore = {
      loadGoals: async () => {
        throw new Error('db down');
      },
      hasNoticeSince: async () => false,
    };
    await expect(notifyStalledGoals(NOW, { store, notify })).resolves.toBeUndefined();
    expect(created).toHaveLength(0);
  });

  it('scene 7: a failure for one goal does not stop the others', async () => {
    const s = setup([goal({ id: 1 }), goal({ id: 2 })]);
    let first = true;
    const notify = async (p: { type: string; title: string; message: string; link?: string }) => {
      if (first) {
        first = false;
        throw new Error('write failed');
      }
      s.created.push(p);
    };
    await notifyStalledGoals(NOW, { store: s.store, notify });
    expect(s.created).toHaveLength(1);
    expect(s.created[0].link).toBe('/goals/detail?id=2');
  });

  it('scene 7: a failing notice lookup creates nothing for that goal and continues', async () => {
    const s = setup([goal({ id: 1 }), goal({ id: 2 })]);
    const store: StallStore = {
      loadGoals: s.store.loadGoals,
      hasNoticeSince: async (link, since) => {
        if (link.endsWith('id=1')) throw new Error('lookup failed');
        return s.store.hasNoticeSince(link, since);
      },
    };
    await notifyStalledGoals(NOW, { store, notify: s.notify });
    expect(s.created.map((n) => n.link)).toEqual(['/goals/detail?id=2']);
  });

  it('boundary: zero goals read successfully creates nothing', async () => {
    const s = setup([]);
    await notifyStalledGoals(NOW, s);
    expect(s.created).toHaveLength(0);
  });

  it('boundary: a notice created at exactly the last movement time does not count as announced', async () => {
    const last = ago(8);
    const s = setup(
      [goal({ tasks: [{ status: 'todo', parentId: null, updatedAt: last }] })],
      [{ link: '/goals/detail?id=5', createdAt: last }],
    );
    await notifyStalledGoals(NOW, s);
    expect(s.created).toHaveLength(1);
  });
});
