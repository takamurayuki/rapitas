/**
 * ci-repair-admission.test
 *
 * Task 1554, example-table rows 4 and 5: a red-CI repair of task A runs in
 * parallel when a global slot is free (B keeps running), and otherwise asks
 * the theme's newest running task B to yield at its next phase boundary, then
 * resumes B from the same phase once the repair item is gone. Also covers the
 * wait ceiling, stale requests, another theme holding the slot, restart, and
 * that B's workflowStatus and uncommitted worktree changes survive.
 */
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';

const logCycleEvent = mock((_e: string, _f?: Record<string, unknown>) => {});
mock.module('../../../../observability', () => ({ logCycleEvent }));

const { admitCiRepairs, __resetAdmissionLogForTests } = await import('../ci-repair-admission');
const { parkItemIfPreemptedForCiRepair } = await import('../ci-repair-preempt-park');
const { CI_REPAIR_PREEMPT_WAIT_MS, __resetPreemptMarksForTests, getPreemptMark } =
  await import('../ci-repair-preempt-state');

const THEME = 49;
const A = 1530; // waiting for CI, now being repaired
const B = 1531; // running in the same theme
const T0 = 1_800_000_000_000;

type Item = { id: number; taskId: number; status: string; queuedAt: Date; themeId: number };

interface FakeDb {
  row: {
    themeId: number;
    status: string;
    enabled: boolean;
    currentTaskId: number | null;
    companionTasksJson: string | null;
    lastRunAt: Date;
  };
  items: Item[];
  repairAt: Map<number, Date>;
  workflowStatus: Map<number, string>;
  globalRunning: number;
}

let db: FakeDb;

function matches(where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    const cur = (db.row as Record<string, unknown>)[k];
    if (v && typeof v === 'object' && 'in' in (v as object)) {
      return ((v as { in: unknown[] }).in ?? []).includes(cur);
    }
    return cur === v;
  });
}

function fakePrisma(): PrismaClient {
  return {
    themeAutoRun: {
      findFirst: async () => ({ ...db.row }),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
        if (!matches(where)) return { count: 0 };
        Object.assign(db.row, data);
        return { count: 1 };
      },
    },
    task: {
      findMany: async ({ where }: { where: { id: { in: number[] } } }) =>
        where.id.in.map((id) => ({ id, status: 'in-progress' })),
    },
    workflowQueueItem: {
      findMany: async () =>
        db.items.filter((i) => i.themeId === THEME && ['queued', 'running'].includes(i.status)),
      // Per-task counts serve the dequeue gate; the bare count is the global running total.
      count: async ({ where }: { where?: { taskId?: number } } = {}) =>
        where?.taskId != null
          ? db.items.filter(
              (i) => i.taskId === where.taskId && ['queued', 'running'].includes(i.status),
            ).length
          : db.globalRunning,
    },
    workflowTransition: {
      findFirst: async ({ where }: { where: { taskId: number } }) => {
        const at = db.repairAt.get(where.taskId);
        return at ? { createdAt: at } : null;
      },
    },
  } as unknown as PrismaClient;
}

const stopTaskAgents = mock(async (_taskId: number) => ({}));
const notifyPreempted = mock(async (_t: number, _task: number, _r: number) => {});
let now = T0;
function deps(globalLimit: number, themeLimit = 4) {
  return {
    now: () => now,
    stopTaskAgents,
    notifyPreempted,
    globalLimit: async () => globalLimit,
    themeLimit: async () => themeLimit,
  };
}

function events(name: string): Array<Record<string, unknown>> {
  return logCycleEvent.mock.calls
    .filter((c) => c[0] === name)
    .map((c) => (c[1] ?? {}) as Record<string, unknown>);
}

/** B runs as head; A's repair item is queued after its ci_repair transition. */
function seedRedCi(): void {
  db = {
    row: {
      themeId: THEME,
      status: 'running',
      enabled: true,
      currentTaskId: B,
      companionTasksJson: '[]',
      lastRunAt: new Date(T0 - 60_000),
    },
    items: [
      { id: 10, taskId: B, status: 'running', queuedAt: new Date(T0 - 120_000), themeId: THEME },
      { id: 11, taskId: A, status: 'queued', queuedAt: new Date(T0), themeId: THEME },
    ],
    repairAt: new Map([[A, new Date(T0 - 1_000)]]),
    workflowStatus: new Map([[B, 'in_progress']]),
    globalRunning: 1,
  };
}

const queue = {
  updateStatus: mock(async (id: number, status: string, extra?: { currentPhase?: string }) => {
    const item = db.items.find((i) => i.id === id);
    if (item) item.status = status;
    return extra;
  }),
};

let worktree = '';
beforeEach(() => {
  __resetPreemptMarksForTests();
  __resetAdmissionLogForTests();
  logCycleEvent.mockClear();
  stopTaskAgents.mockClear();
  notifyPreempted.mockClear();
  queue.updateStatus.mockClear();
  now = T0;
  seedRedCi();
  worktree = mkdtempSync(join(tmpdir(), 'ci-preempt-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: worktree });
  writeFileSync(join(worktree, 'wip.ts'), 'export const wip = 1;\n');
});
afterEach(() => rmSync(worktree, { recursive: true, force: true }));

describe('A の CI が赤、空き枠あり（例の表 4 行目）', () => {
  it('A を同伴に加え、B は止めない。2 回呼んでも同伴は 1 件', async () => {
    await admitCiRepairs(fakePrisma(), THEME, deps(2));
    await admitCiRepairs(fakePrisma(), THEME, deps(2));

    expect(JSON.parse(db.row.companionTasksJson ?? '[]')).toEqual([{ taskId: A, since: T0 }]);
    expect(db.row.currentTaskId).toBe(B);
    expect(getPreemptMark(B)).toBeUndefined();
    expect(stopTaskAgents).not.toHaveBeenCalled();
    expect(notifyPreempted).not.toHaveBeenCalled();
    expect(events('theme.ci_repair_admitted')[0]).toMatchObject({ task: A, mode: 'parallel' });
  });

  it('テーマ内・全体ともに空きがあれば、中断の要求を出さず overThemeCap も残さない', async () => {
    await admitCiRepairs(fakePrisma(), THEME, deps(2, 2));
    expect(getPreemptMark(B)).toBeUndefined();
    expect(events('theme.ci_repair_admitted')[0]).not.toHaveProperty('overThemeCap');
    expect(events('theme.ci_repair_preempt_requested')).toHaveLength(0);
  });

  it('先頭が空のテーマでは A を先頭にする（同伴なしのテーマでも受け入れる）', async () => {
    db.row.currentTaskId = null;
    db.items = db.items.filter((i) => i.taskId === A);
    db.globalRunning = 0;
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    expect(db.row.currentTaskId).toBe(A);
  });

  it('ci_repair より前に積まれた古い項目は修正として扱わない', async () => {
    db.items[1].queuedAt = new Date(T0 - 60_000);
    await admitCiRepairs(fakePrisma(), THEME, deps(2));
    expect(db.row.companionTasksJson).toBe('[]');
  });
});

describe('A の CI が赤、空き枠なし（例の表 5 行目）', () => {
  it('B に中断を要求し、区切りで queued に戻し、修正後に同じフェーズから再開する', async () => {
    const prisma = fakePrisma();
    await admitCiRepairs(prisma, THEME, deps(1));
    await admitCiRepairs(prisma, THEME, deps(1));
    expect(getPreemptMark(B)).toMatchObject({ repairTaskId: A, state: 'requested' });
    expect(notifyPreempted).toHaveBeenCalledTimes(1);
    expect(notifyPreempted).toHaveBeenCalledWith(THEME, B, A);

    // Runner: B's next phase is about to dispatch.
    const notify = mock(() => {});
    const parked = await parkItemIfPreemptedForCiRepair(
      queue,
      { id: 10, taskId: B },
      'in_progress',
      notify,
    );
    expect(parked).toBe(true);
    expect(queue.updateStatus).toHaveBeenCalledWith(10, 'queued', { currentPhase: 'in_progress' });
    expect(getPreemptMark(B)?.state).toBe('parked');
    expect(events('task.preempted_for_ci_repair')[0]).toMatchObject({ via: 'boundary' });

    // The slot is free: the repair is admitted (and the runner dequeues priority 60 first).
    db.globalRunning = 0;
    await admitCiRepairs(prisma, THEME, deps(1));
    expect(events('theme.ci_repair_admitted')[0]).toMatchObject({ mode: 'after_preempt' });
    // A parked task must not park again when it is dequeued while the repair runs.
    expect(
      await parkItemIfPreemptedForCiRepair(queue, { id: 10, taskId: B }, 'in_progress', notify),
    ).toBe(false);

    // Repair item finished (back to CI wait): B's mark clears and it resumes.
    db.items = db.items.filter((i) => i.taskId !== A);
    await admitCiRepairs(prisma, THEME, deps(1));
    expect(getPreemptMark(B)).toBeUndefined();
    expect(events('task.resumed_after_ci_repair')).toHaveLength(1);

    // Phase and worktree are untouched by the whole cycle; nothing was stopped.
    expect(db.workflowStatus.get(B)).toBe('in_progress');
    expect(readFileSync(join(worktree, 'wip.ts'), 'utf8')).toBe('export const wip = 1;\n');
    const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: worktree });
    expect(status.stdout.toString()).toContain('wip.ts');
    expect(stopTaskAgents).not.toHaveBeenCalled();
  });

  it('待つ上限を超えても B が走っていれば、revert せずに止めて forced にする', async () => {
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    now = T0 + CI_REPAIR_PREEMPT_WAIT_MS - 1;
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    expect(stopTaskAgents).not.toHaveBeenCalled();
    now = T0 + CI_REPAIR_PREEMPT_WAIT_MS;
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    expect(getPreemptMark(B)?.state).toBe('forced');
    expect(stopTaskAgents).toHaveBeenCalledWith(B);
    expect(events('task.preempted_for_ci_repair')[0]).toMatchObject({ via: 'ceiling' });
    expect(readFileSync(join(worktree, 'wip.ts'), 'utf8')).toBe('export const wip = 1;\n');
  });

  it('要求の後に B が丸ごと終わったら、古い要求を消して park しない', async () => {
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    db.items = db.items.filter((i) => i.taskId !== B);
    db.globalRunning = 0;
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    expect(getPreemptMark(B)).toBeUndefined();
    expect(events('theme.ci_repair_admitted')).toHaveLength(1);
    expect(
      await parkItemIfPreemptedForCiRepair(queue, { id: 10, taskId: B }, 'in_progress', () => {}),
    ).toBe(false);
  });

  it('他のテーマが枠を使っているだけなら中断せず、待ちのログを 1 回だけ残す', async () => {
    db.row.currentTaskId = null;
    db.items = db.items.filter((i) => i.taskId === A);
    db.globalRunning = 1; // another theme's item
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    expect(events('theme.ci_repair_waiting_global_slot')).toHaveLength(1);
    expect(notifyPreempted).not.toHaveBeenCalled();
    expect(stopTaskAgents).not.toHaveBeenCalled();
  });

  it('再起動で印が消えても B は park されず作業は失われない（A は priority 60 で待つ）', async () => {
    await admitCiRepairs(fakePrisma(), THEME, deps(1));
    __resetPreemptMarksForTests();
    expect(
      await parkItemIfPreemptedForCiRepair(queue, { id: 10, taskId: B }, 'in_progress', () => {}),
    ).toBe(false);
    expect(db.items.find((i) => i.id === 10)?.status).toBe('running');
    expect(readFileSync(join(worktree, 'wip.ts'), 'utf8')).toBe('export const wip = 1;\n');
  });
});
