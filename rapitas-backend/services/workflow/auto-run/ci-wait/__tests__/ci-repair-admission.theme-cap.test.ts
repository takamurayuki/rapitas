/**
 * ci-repair-admission.theme-cap.test
 *
 * Task 1554 re-plan: a red-CI repair respects BOTH the global cap and the
 * per-theme cap. With the theme full it is not reserved and the theme's
 * running task is asked to yield; once that task parks, the repair is
 * reserved and passes the dequeue gate while the yielded task is held, and
 * the yielded task resumes from its saved phase after the repair item ends.
 * Also reproduces the two races the verifier found (admission-race and
 * resume-mark-before-outcome).
 */
import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  A,
  B,
  T0,
  THEME,
  fakePrisma,
  seedRedCi,
  type FakeDb,
} from './ci-repair-fake-db.test-support';

const logCycleEvent = mock((_e: string, _f?: Record<string, unknown>) => {});
mock.module('../../../../observability', () => ({ logCycleEvent }));

const { admitCiRepairs, __resetAdmissionLogForTests } = await import('../ci-repair-admission');
const { parkItemIfPreemptedForCiRepair } = await import('../ci-repair-preempt-park');
const { __resetPreemptMarksForTests, getPreemptMark, setPreemptMark } =
  await import('../ci-repair-preempt-state');
const { shouldHoldCiRepairDequeue } = await import('../ci-repair-dequeue-gate');
const { handleDeferredOrPreemptedOutcome } = await import('../ci-wait-outcome');
const { WorkflowQueueService } = await import('../../../workflow-queue');

let db: FakeDb;
const stopTaskAgents = mock(async (_taskId: number) => ({}));
const notifyPreempted = mock(async (_t: number, _task: number, _r: number) => {});
const deps = (globalLimit: number, themeLimit: number) => ({
  now: () => T0,
  stopTaskAgents,
  notifyPreempted,
  globalLimit: async () => globalLimit,
  themeLimit: async () => themeLimit,
});
const queue = {
  updateStatus: mock(async (id: number, status: string) => {
    const item = db.items.find((i) => i.id === id);
    if (item) item.status = status;
  }),
};
const park = () =>
  parkItemIfPreemptedForCiRepair(queue, { id: 10, taskId: B }, 'in_progress', () => {});
const events = (name: string) =>
  logCycleEvent.mock.calls
    .filter((c) => c[0] === name)
    .map((c) => (c[1] ?? {}) as Record<string, unknown>);
const companions = () => JSON.parse(db.row.companionTasksJson ?? '[]');

let worktree = '';
beforeEach(() => {
  __resetPreemptMarksForTests();
  __resetAdmissionLogForTests();
  logCycleEvent.mockClear();
  stopTaskAgents.mockClear();
  notifyPreempted.mockClear();
  db = seedRedCi();
  worktree = mkdtempSync(join(tmpdir(), 'ci-theme-cap-'));
  Bun.spawnSync(['git', 'init', '-q'], { cwd: worktree });
  writeFileSync(join(worktree, 'wip.ts'), 'export const wip = 1;\n');
});
afterEach(() => rmSync(worktree, { recursive: true, force: true }));

describe('テーマ内の上限を守る', () => {
  it('テーマ内の上限 1・全体 2・B が running なら、A は予約されず B に中断が要求される', async () => {
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 1));
    expect(companions()).toEqual([]);
    expect(getPreemptMark(B)).toMatchObject({ repairTaskId: A, state: 'requested' });
    expect(events('theme.ci_repair_preempt_requested')[0]).toMatchObject({
      task: B,
      reason: 'theme_cap',
    });
    expect(events('theme.ci_repair_admitted')).toHaveLength(0);
    expect(notifyPreempted).toHaveBeenCalledTimes(1);
  });

  it('B が境界で park したら、次の tick で A を予約する（譲っている B は数えない）', async () => {
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 1));
    expect(await park()).toBe(true);
    db.globalRunning = 0;
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 1));
    expect(companions()).toEqual([{ taskId: A, since: T0 }]);
    expect(events('theme.ci_repair_admitted')[0]).toMatchObject({ mode: 'after_preempt' });
  });

  it('admission-race: 予約後に他テーマが全体の空きを取ったら、次の tick で B に中断を要求する', async () => {
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 4));
    expect(companions()).toEqual([{ taskId: A, since: T0 }]);
    db.globalRunning = 2; // another theme took the free slot; A is still queued
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 4));
    expect(getPreemptMark(B)).toMatchObject({ repairTaskId: A, state: 'requested' });
    expect(events('theme.ci_repair_preempt_requested')[0]).toMatchObject({
      reason: 'global_slot',
    });
  });

  it('resume-mark-before-outcome: forced の B は解決されるまで印を残し、block せず再投入される', async () => {
    const C = 1599;
    db.row.currentTaskId = C;
    db.row.companionTasksJson = JSON.stringify([{ taskId: B, since: T0 - 30_000 }]);
    setPreemptMark(B, { repairTaskId: A, themeId: THEME, requestedAt: T0, state: 'forced' });
    // B's item ended as failed after the ceiling stop, and A's repair item has finished too.
    db.items = [
      { id: 10, taskId: B, status: 'failed', queuedAt: new Date(T0 - 120_000), themeId: THEME },
    ];
    await admitCiRepairs(fakePrisma(db), THEME, deps(1, 1));
    expect(getPreemptMark(B)?.state).toBe('forced');

    const enqueue = mock(async () => ({}));
    const spy = spyOn(WorkflowQueueService, 'getInstance').mockReturnValue({ enqueue } as never);
    try {
      const out = await handleDeferredOrPreemptedOutcome(
        fakePrisma(db),
        THEME,
        B,
        { status: 'failed' },
        { status: 'in-progress', workflowStatus: 'in_progress' },
      );
      expect(out).toBe('requeued');
      expect(enqueue).toHaveBeenCalledWith({ taskId: B, themeId: THEME, priority: 50 });
    } finally {
      spy.mockRestore();
    }
    // B has an active item again: the next tick clears the mark and logs the resume.
    db.items.push({ id: 12, taskId: B, status: 'queued', queuedAt: new Date(T0), themeId: THEME });
    await admitCiRepairs(fakePrisma(db), THEME, deps(1, 1));
    expect(getPreemptMark(B)).toBeUndefined();
    expect(events('task.resumed_after_ci_repair')).toHaveLength(1);
  });

  it('取り出しを通した中断と再開: 門は譲った B を止めて A を通し、修正後に B を同じフェーズで通す', async () => {
    const prisma = fakePrisma(db);
    const aItem = { taskId: A, themeId: THEME, priority: 60, queuedAt: new Date(T0) };
    const bItem = { taskId: B, themeId: THEME, priority: 50, queuedAt: new Date(T0 - 120_000) };
    expect(await shouldHoldCiRepairDequeue(prisma, aItem)).toBe(true); // no reservation yet

    await admitCiRepairs(prisma, THEME, deps(1, 1));
    expect(await park()).toBe(true);
    db.globalRunning = 0;
    expect(await shouldHoldCiRepairDequeue(prisma, bItem)).toBe(true);

    await admitCiRepairs(prisma, THEME, deps(1, 1));
    expect(await shouldHoldCiRepairDequeue(prisma, aItem)).toBe(false);
    db.items.find((i) => i.id === 11)!.status = 'running';
    db.globalRunning = 1;
    await admitCiRepairs(prisma, THEME, deps(1, 1));
    expect(getPreemptMark(B)?.state).toBe('parked');
    expect(await shouldHoldCiRepairDequeue(prisma, bItem)).toBe(true);

    // The repair item finishes (A back to CI wait): B resumes through the gate.
    db.items = db.items.filter((i) => i.id !== 11);
    db.globalRunning = 0;
    await admitCiRepairs(prisma, THEME, deps(1, 1));
    expect(getPreemptMark(B)).toBeUndefined();
    expect(events('task.resumed_after_ci_repair')).toHaveLength(1);
    expect(await shouldHoldCiRepairDequeue(prisma, bItem)).toBe(false);
    expect(db.items.find((i) => i.id === 10)?.status).toBe('queued');
    expect(db.workflowStatus.get(B)).toBe('in_progress');
    expect(readFileSync(join(worktree, 'wip.ts'), 'utf8')).toBe('export const wip = 1;\n');
    const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: worktree });
    expect(status.stdout.toString()).toContain('wip.ts');
    expect(stopTaskAgents).not.toHaveBeenCalled();
  });

  it('再開後の 2 回目の赤で、もう一度中断を要求する', async () => {
    await admitCiRepairs(fakePrisma(db), THEME, deps(1, 1));
    await park();
    db.items = db.items.filter((i) => i.id !== 11);
    await admitCiRepairs(fakePrisma(db), THEME, deps(1, 1));
    expect(getPreemptMark(B)).toBeUndefined();
    // B runs again, then A's CI goes red a second time.
    db.items.find((i) => i.id === 10)!.status = 'running';
    db.row.companionTasksJson = '[]';
    db.globalRunning = 1;
    db.repairAt.set(A, new Date(T0 + 600_000));
    db.items.push({
      id: 13,
      taskId: A,
      status: 'queued',
      queuedAt: new Date(T0 + 600_000),
      themeId: THEME,
    });
    await admitCiRepairs(fakePrisma(db), THEME, deps(1, 1));
    expect(getPreemptMark(B)).toMatchObject({ repairTaskId: A, state: 'requested' });
  });

  it('同じ tick で 2 回呼ばれても 1 回分しか効かない（選定前と解決前の二重呼び出し）', async () => {
    // Parallel admission: one reservation and one admitted line.
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 4));
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 4));
    expect(companions()).toEqual([{ taskId: A, since: T0 }]);
    expect(events('theme.ci_repair_admitted')).toHaveLength(1);
    // Theme-cap preemption: one request and one notification.
    __resetPreemptMarksForTests();
    __resetAdmissionLogForTests();
    logCycleEvent.mockClear();
    db = seedRedCi();
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 1));
    await admitCiRepairs(fakePrisma(db), THEME, deps(2, 1));
    expect(events('theme.ci_repair_preempt_requested')).toHaveLength(1);
    expect(notifyPreempted).toHaveBeenCalledTimes(1);
    expect(stopTaskAgents).not.toHaveBeenCalled();
  });
});
