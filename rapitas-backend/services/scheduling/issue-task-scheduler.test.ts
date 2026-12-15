/**
 * issue-task-scheduler tests: the default wiring into the sync (only gh/DB faked), stop and registration.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startIssueTaskScheduler, stopIssueTaskScheduler } from './issue-task-scheduler';
import type { IssueTaskDeps } from '../github-issues/issue-task-sync';
import type { OpenIssue } from '../github-issues/issue-task-decision';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Waits out a cycle still in flight: cycles are shared process-wide, so a leftover one would swallow the next test's run.
afterEach(async () => {
  stopIssueTaskScheduler();
  await sleep(80);
});

const issue: OpenIssue = {
  number: 5,
  title: 't',
  body: '',
  labels: ['rapitas:task'],
  updatedAt: '2026-12-16T00:00:00Z',
};

/** Fake gh/DB boundaries; everything above them is the real sync. */
function boundary(over: Partial<IssueTaskDeps> = {}) {
  const calls = { fetch: 0, created: [] as number[], notes: [] as string[] };
  const deps: IssueTaskDeps = {
    fetchIssues: async () => {
      calls.fetch++;
      return { ok: true, issues: [issue] };
    },
    findTaskStates: async () => new Map(calls.created.map((n) => [n, 'open' as const])),
    resolveThemeId: async () => ({ themeId: 7 }),
    createTask: async (_s, n) => {
      calls.created.push(n);
      return n;
    },
    hasRecentReview: async () => false,
    notifyReview: async (_t, m) => {
      calls.notes.push(m);
    },
    now: () => Date.parse('2026-12-16T00:00:00Z'),
    ...over,
  };
  return { deps, calls };
}

describe('scheduler', () => {
  test('scheduler: start runs sync once then on interval', async () => {
    const b = boundary();
    startIssueTaskScheduler(20, b.deps);
    await sleep(90);
    expect(b.calls.fetch).toBeGreaterThanOrEqual(2);
    expect(b.calls.created).toEqual([5]);
  });
  test('scheduler: weekly list goes out through the scheduler entry', async () => {
    const old = {
      ...issue,
      number: 8,
      title: '古い',
      labels: [],
      updatedAt: '2026-11-01T00:00:00Z',
    };
    const doneOpen = { ...issue, number: 9, title: '完了済み' };
    const b = boundary({
      fetchIssues: async () => ({ ok: true, issues: [old, doneOpen] }),
      findTaskStates: async () => new Map([[9, 'done' as const]]),
    });
    startIssueTaskScheduler(1000, b.deps);
    await sleep(40);
    expect(b.calls.notes).toHaveLength(1);
    expect(b.calls.notes[0]).toContain('#8 古い');
    expect(b.calls.notes[0]).toContain('#9 完了済み');
    expect(b.calls.notes[0]).toContain('完了済みだが開いている');
    expect(b.calls.created).toEqual([]);
  });
  test('scheduler: not called after stop', async () => {
    const b = boundary();
    startIssueTaskScheduler(20, b.deps);
    stopIssueTaskScheduler();
    await sleep(70);
    expect(b.calls.fetch).toBeLessThanOrEqual(1);
  });
  test('scheduler: stop while the fetch is pending files nothing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = boundary({
      fetchIssues: async () => {
        await gate;
        return { ok: true, issues: [issue] };
      },
    });
    startIssueTaskScheduler(1000, b.deps);
    stopIssueTaskScheduler();
    release();
    await sleep(30);
    expect(b.calls.created).toEqual([]);
  });
  test('scheduler: a failing cycle does not stop the schedule', async () => {
    let n = 0;
    const b = boundary({
      findTaskStates: async () => {
        n++;
        throw new Error('db down');
      },
    });
    startIssueTaskScheduler(20, b.deps);
    await sleep(90);
    expect(n).toBeGreaterThanOrEqual(2);
    expect(b.calls.created).toEqual([]);
  });
  test('scheduler: slow cycle is not overlapped', async () => {
    let active = 0;
    let max = 0;
    const b = boundary({
      fetchIssues: async () => {
        active++;
        max = Math.max(max, active);
        await sleep(40);
        active--;
        return { ok: true, issues: [] };
      },
    });
    startIssueTaskScheduler(10, b.deps);
    await sleep(100);
    expect(max).toBe(1);
  });
  test('scheduler: a second start is ignored', async () => {
    const b = boundary();
    startIssueTaskScheduler(1000, b.deps);
    startIssueTaskScheduler(1000, b.deps);
    await sleep(30);
    expect(b.calls.fetch).toBe(1);
  });
  test('startup: registers issue-task-scheduler', () => {
    const src = readFileSync(join(import.meta.dir, '../system/startup-warmup.ts'), 'utf8');
    expect(src).toContain("['issue-task-scheduler', () => startIssueTaskScheduler()]");
  });
});
