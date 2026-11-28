/**
 * ci-repair-dequeue-gate.test
 *
 * Task 1554 (re-plan): the runner dequeues by the global cap alone, so the
 * per-theme cap is enforced at dequeue time. A red-CI repair item without a
 * reservation in its theme's running set is held, a reserved one passes, a
 * task yielding its slot to a repair is held, everything unrelated passes,
 * and a read error fails open.
 */
import { describe, test, expect, beforeEach } from 'bun:test';

const { shouldHoldCiRepairDequeue } = await import('../ci-repair-dequeue-gate');
const { __resetPreemptMarksForTests, setPreemptMark } = await import('../ci-repair-preempt-state');

const THEME = 49;
const A = 1530; // red-CI repair
const B = 1531; // running in the theme
const T0 = new Date('2026-11-26T05:00:00Z');

interface Db {
  head: number | null;
  companions: Array<{ taskId: number; since: number }>;
  enabled: boolean;
  status: string;
  repairAt: Date | null;
  activeItems: Array<{ taskId: number; status: string }>;
  fail: boolean;
}
let db: Db;

function tx() {
  const guard = () => {
    if (db.fail) throw new Error('db down');
  };
  return {
    themeAutoRun: {
      findFirst: async () => {
        guard();
        return {
          themeId: THEME,
          enabled: db.enabled,
          status: db.status,
          currentTaskId: db.head,
          companionTasksJson: JSON.stringify(db.companions),
        };
      },
    },
    workflowTransition: {
      findFirst: async () => {
        guard();
        return db.repairAt ? { createdAt: db.repairAt } : null;
      },
    },
    workflowQueueItem: {
      count: async ({ where }: { where: { taskId: number } }) => {
        guard();
        return db.activeItems.filter((i) => i.taskId === where.taskId).length;
      },
      findMany: async ({ where }: { where: { taskId: number } }) => {
        guard();
        return db.activeItems
          .map((i, idx) => ({ id: idx + 1, ...i }))
          .filter((i) => i.taskId === where.taskId);
      },
    },
  } as never;
}

const repairItem = { taskId: A, themeId: THEME, priority: 60, queuedAt: T0 };

beforeEach(() => {
  __resetPreemptMarksForTests();
  db = {
    head: B,
    companions: [],
    enabled: true,
    status: 'running',
    repairAt: new Date(T0.getTime() - 1_000),
    activeItems: [{ taskId: A, status: 'queued' }],
    fail: false,
  };
});

describe('CI 修正の取り出しの門', () => {
  test('予約前（動作中集合にいない）の修正は取り出さない', async () => {
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(true);
  });

  test('予約済み（同伴または先頭）の修正は取り出す', async () => {
    db.companions = [{ taskId: A, since: T0.getTime() }];
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(false);
    db.companions = [];
    db.head = A;
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(false);
  });

  test('修正に枠を譲っている B は、修正が active な間は取り出さない', async () => {
    setPreemptMark(B, { repairTaskId: A, themeId: THEME, requestedAt: 0, state: 'parked' });
    const bItem = { taskId: B, themeId: THEME, priority: 50, queuedAt: T0 };
    expect(await shouldHoldCiRepairDequeue(tx(), bItem)).toBe(true);
    // The repair item ended: B passes again and resumes from its saved phase.
    db.activeItems = [];
    expect(await shouldHoldCiRepairDequeue(tx(), bItem)).toBe(false);
  });

  test('要求だけで未 park の B（requested）は門で止めない', async () => {
    setPreemptMark(B, { repairTaskId: A, themeId: THEME, requestedAt: 0, state: 'requested' });
    expect(
      await shouldHoldCiRepairDequeue(tx(), {
        taskId: B,
        themeId: THEME,
        priority: 50,
        queuedAt: T0,
      }),
    ).toBe(false);
  });

  test('通常の priority・テーマなし・自動実行の止まったテーマ・ci_repair より古い項目は通す', async () => {
    expect(await shouldHoldCiRepairDequeue(tx(), { ...repairItem, priority: 50 })).toBe(false);
    expect(await shouldHoldCiRepairDequeue(tx(), { ...repairItem, themeId: null })).toBe(false);
    db.status = 'paused_user';
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(false);
    db.status = 'running';
    db.enabled = false;
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(false);
    db.enabled = true;
    db.repairAt = null;
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(false);
    db.repairAt = new Date(T0.getTime() + 60_000);
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(false);
  });

  test('読み取りエラーは fail-open で通す', async () => {
    db.fail = true;
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(false);
  });

  test('再起動で印が消えても、予約のない修正は取り出さない（DB 判定）', async () => {
    __resetPreemptMarksForTests();
    expect(await shouldHoldCiRepairDequeue(tx(), repairItem)).toBe(true);
  });
});
